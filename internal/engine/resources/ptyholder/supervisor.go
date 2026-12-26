// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

// Phase is what the engine knows of its user's holder.
type Phase string

const (
	// Not yet asked.
	PhaseUnknown Phase = "unknown"
	// A holder of this protocol version answers.
	PhaseAnswers Phase = "answers"
	// None answers; the next start is due at State.NextStart.
	PhaseDown Phase = "down"
	// A holder that speaks another protocol version has the socket, and the user's terminals.
	// It is never stopped or replaced by the engine: State.Info.V is the version it speaks.
	PhaseOtherVersion Phase = "other-version"
)

// State is the supervisor's account of the holder, for the engine's status and its log. None
// of it is anything a terminal showed.
type State struct {
	Phase Phase
	// The run that answers; with PhaseOtherVersion only V is set.
	Info Info
	// Why no holder answers, or why one could not be started.
	Err string
	// How many times this engine asked the service manager for a holder.
	Starts int
	// When the phase last changed, and with PhaseDown when the next start is due.
	Since, NextStart time.Time
}

// SupervisorConfig is what a Supervisor is made of.
type SupervisorConfig struct {
	// Starts a holder under the user's service manager; its Socket is the one watched.
	Starter *Starter
	// Diagnostics, one line a change. nil discards them.
	Logf func(format string, args ...any)
	// Called after every change of phase or of the run that answers, from the supervisor's
	// goroutine; it must not block.
	OnState func(State)

	// How often a holder that answers is asked again; 0 is five seconds.
	Poll time.Duration
	// How long Ensure waits for the supervisor's next look at the holder; 0 is ten seconds.
	EnsureWait time.Duration
	// The wait before the next start doubles from MinBackoff to MaxBackoff with every start,
	// and is forgotten once a holder has answered for Stable; 0 is one second, five minutes
	// and one minute.
	MinBackoff, MaxBackoff, Stable time.Duration
}

// Supervisor keeps one holder answering for the engine's user: it starts one when none
// answers, and starts the next when that one is gone. It stops one only when told to (Restart),
// and ending the supervisor leaves the holder running: an engine that restarts or is updated
// finds the same holder, with its shells, on the socket.
//
// A holder that is gone took its terminals with it. The starts that follow are spaced by a
// wait that doubles, so a holder that cannot run costs one start every MaxBackoff and no more.
type Supervisor struct {
	cfg    SupervisorConfig
	client *Client

	// One probe or start at a time: the loop's and a caller's of Ensure.
	work sync.Mutex

	mu      sync.Mutex
	st      State
	backoff time.Duration
	// Since when a holder has answered without a gap, and the run that last did.
	answering time.Time
	lastRun   Info
	onRun     []func(Info)
	// Run is watching, or has ended; when the last look it finished began; what that holder
	// of another version said.
	running  bool
	ended    bool
	looked   time.Time
	otherErr error
	wake     chan struct{}
}

func NewSupervisor(cfg SupervisorConfig) *Supervisor {
	if cfg.Poll <= 0 {
		cfg.Poll = 5 * time.Second
	}
	if cfg.MinBackoff <= 0 {
		cfg.MinBackoff = time.Second
	}
	if cfg.MaxBackoff <= 0 {
		cfg.MaxBackoff = 5 * time.Minute
	}
	if cfg.EnsureWait <= 0 {
		cfg.EnsureWait = 10 * time.Second
	}
	if cfg.Stable <= 0 {
		cfg.Stable = time.Minute
	}
	return &Supervisor{cfg: cfg, client: &Client{Socket: cfg.Starter.Socket}, st: State{Phase: PhaseUnknown, Since: time.Now()},
		wake: make(chan struct{}, 1)}
}

// Client reaches the supervised holder. It is the same for the supervisor's life: every call
// is a connection of its own, so it finds whichever run answers.
func (s *Supervisor) Client() *Client { return s.client }

// Provider is the supervised holder as the resource manager's terminal provider. A create
// that finds no holder asks the supervisor for one, which keeps to the same spacing of starts
// as the supervisor itself.
func (s *Supervisor) Provider() *Provider {
	return &Provider{Client: s.client, Ensure: s.Ensure}
}

// OnRun registers f to be called with every run of the holder the supervisor finds answering
// that is not the run it found before, the first one included. Every terminal recorded under
// another run (Info.PID and Info.Start) is lost: its shell ended with that holder. f is called
// from the supervisor's goroutine and must not block; register before Run.
func (s *Supervisor) OnRun(f func(Info)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onRun = append(s.onRun, f)
}

func (s *Supervisor) State() State {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.st
}

// Lacks is what the holder that answers lacks (Info.Lacks); nil when none does.
func (s *Supervisor) Lacks() []string {
	if st := s.State(); st.Phase == PhaseAnswers {
		return st.Info.Lacks()
	}
	return nil
}

// ErrNoHolder is Restart's when the terminals are closed and no next holder answered in time.
var ErrNoHolder = errors.New("no terminal holder answers")

// Restart stops a holder that lacks something, which ends every terminal in it, and returns once
// the next answers. One that lacks nothing, or that this engine could not replace, is left alone.
func (s *Supervisor) Restart(ctx context.Context) error {
	level, err := s.stopOlder(ctx)
	if err != nil {
		return fmt.Errorf("holder: not stopped: %w", err)
	}
	if level {
		return nil
	}
	if err := s.Ensure(ctx); err != nil {
		return fmt.Errorf("%w: %w", ErrNoHolder, err)
	}
	return nil
}

// stopOlder leaves no holder, or one that lacks nothing (level).
func (s *Supervisor) stopOlder(ctx context.Context) (level bool, err error) {
	s.work.Lock()
	defer s.work.Unlock()
	hctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	info, err := s.client.Hello(hctx)
	cancel()
	switch {
	case err != nil && s.held():
		return false, err
	case err != nil:
		return false, nil
	case len(info.Lacks()) == 0:
		return true, nil
	}
	s.mu.Lock()
	ended := s.ended
	s.mu.Unlock()
	if ended {
		return false, errEnded
	}
	if err := s.cfg.Starter.check(); err != nil {
		return false, err
	}
	if _, err := exec.LookPath(s.cfg.Starter.Self); err != nil {
		return false, err
	}
	if err := s.cfg.Starter.stop(ctx); err != nil {
		if s.held() {
			return false, err
		}
		s.logf("terminal holder: gone, though its stop failed: %v", err)
	}
	return false, nil
}

// held is whether a process listens on the socket, answering or not. Only a refused connection or no
// socket at all says that none does.
func (s *Supervisor) held() bool {
	c, err := net.Dial("unix", s.client.Socket)
	if err == nil {
		_ = c.Close()
	}
	return !errors.Is(err, syscall.ECONNREFUSED) && !errors.Is(err, fs.ErrNotExist)
}

func (s *Supervisor) logf(format string, args ...any) {
	if s.cfg.Logf != nil {
		s.cfg.Logf(format, args...)
	}
}

// Run watches the holder until ctx ends. It returns without touching the holder.
func (s *Supervisor) Run(ctx context.Context) {
	s.mu.Lock()
	s.running = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.running, s.ended = false, true
		s.mu.Unlock()
	}()
	for ctx.Err() == nil {
		began := time.Now()
		_ = s.step(ctx, false)
		if ctx.Err() != nil {
			// A look cut short found nothing out: nobody is to take it for an answer.
			return
		}
		s.mu.Lock()
		s.looked = began
		st := s.st
		s.mu.Unlock()
		// The next look is a poll away, or sooner when a start falls due before that. A look
		// that made no start and found no holder waits the poll like any other: whatever
		// refuses at the socket is not asked in a loop.
		wait := s.cfg.Poll
		if until := time.Until(st.NextStart); st.Phase == PhaseDown && until > 0 {
			wait = min(until, wait)
		}
		t := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-s.wake:
			t.Stop()
		case <-t.C:
		}
	}
}

// Ensure returns nil once a holder answers, and otherwise why none does. It makes no start of
// its own while the supervisor runs: it asks the supervisor to look now and waits for that
// look, no longer than EnsureWait, so that a holder that is there and does not answer, or a
// start that takes its time, holds a terminal's creation for a bounded time and no other
// caller behind it. A start that failed a moment ago is not tried again for every terminal
// that is asked for. Once Run has ended the engine is ending, and none is started.
func (s *Supervisor) Ensure(ctx context.Context) error {
	s.mu.Lock()
	running, ended := s.running, s.ended
	s.mu.Unlock()
	if ended {
		return errEnded
	}
	if !running {
		return s.step(ctx, true)
	}
	// A look in flight began before this was asked: one that began after it is the answer.
	asked := time.Now()
	deadline := time.NewTimer(s.cfg.EnsureWait)
	defer deadline.Stop()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case s.wake <- struct{}{}:
		default:
		}
		s.mu.Lock()
		st, looked, ended := s.st, s.looked, s.ended
		s.mu.Unlock()
		if ended {
			return errEnded
		}
		if !looked.Before(asked) {
			if st.Phase == PhaseAnswers {
				return nil
			}
			return s.why(st)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			return fmt.Errorf("%w: the terminal holder did not answer within %v: %v", ErrUnreachable, s.cfg.EnsureWait, s.why(st))
		case <-tick.C:
		}
	}
}

var errEnded = fmt.Errorf("%w: the engine is ending and starts no terminal holder", ErrUnreachable)

func (s *Supervisor) why(st State) error {
	switch st.Phase {
	case PhaseAnswers:
		// The look that will say so is still waiting for it.
		return fmt.Errorf("%w: the terminal holder (pid %d) answered before and is not answering now", ErrUnreachable, st.Info.PID)
	case PhaseOtherVersion:
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.otherErr
	case PhaseDown:
		if until := time.Until(st.NextStart); until > 0 {
			return fmt.Errorf("%w: %s; the next start is in %v", ErrUnreachable, st.Err, until.Round(time.Second))
		}
		return fmt.Errorf("%w: %s", ErrUnreachable, st.Err)
	}
	return fmt.Errorf("%w: the terminal holder has not been looked for yet", ErrUnreachable)
}

func (s *Supervisor) step(ctx context.Context, asked bool) error {
	s.work.Lock()
	defer s.work.Unlock()
	hctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	info, err := s.client.Hello(hctx)
	cancel()
	switch {
	case err == nil:
		s.answers(info)
		return nil
	case ctx.Err() != nil:
		return ctx.Err()
	case errors.Is(err, ErrOtherVersion):
		s.other(err)
		return err
	case !errors.Is(err, ErrUnreachable):
		// A holder is there and refused the hello: nothing a second holder would mend.
		s.down(err.Error(), false)
		return err
	}
	s.mu.Lock()
	due, starts, was := s.st.NextStart, s.st.Starts, s.st
	s.mu.Unlock()
	if starts > 0 && time.Now().Before(due) {
		// Why the last start came to nothing says more than that nothing is there.
		why := err.Error()
		if was.Phase == PhaseDown && was.Err != "" {
			why = was.Err
		}
		s.down(why, false)
		if asked {
			return fmt.Errorf("%s; the next start is in %v", why, time.Until(due).Round(time.Second))
		}
		return err
	}
	serr := s.cfg.Starter.Ensure(ctx)
	if ctx.Err() != nil {
		// The engine is ending: whatever the start came to, it is the next engine's to find.
		return ctx.Err()
	}
	if errors.Is(serr, ErrOtherVersion) {
		s.other(serr)
		return serr
	}
	if serr == nil {
		hctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		info, serr = s.client.Hello(hctx)
		cancel()
	}
	if serr != nil {
		s.down(serr.Error(), true)
		return serr
	}
	s.started()
	s.answers(info)
	return nil
}

// A start was made, whatever came of it: the next one waits longer.
func (s *Supervisor) spaceLocked() {
	s.backoff = min(max(2*s.backoff, s.cfg.MinBackoff), s.cfg.MaxBackoff)
	s.st.Starts++
	s.st.NextStart = time.Now().Add(s.backoff)
}

func (s *Supervisor) started() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.spaceLocked()
}

func (s *Supervisor) answers(info Info) {
	s.mu.Lock()
	now := time.Now()
	was := s.st
	newRun := was.Phase != PhaseAnswers || was.Info.PID != info.PID || was.Info.Start != info.Start
	if newRun {
		s.answering = now
	} else if now.Sub(s.answering) >= s.cfg.Stable {
		s.backoff = 0
	}
	known := s.lastRun
	s.lastRun = info
	changed := newRun || was.Info != info
	if changed {
		s.st.Phase, s.st.Info, s.st.Err = PhaseAnswers, info, ""
		if newRun {
			s.st.Since = now
		}
	}
	st := s.st
	var fs []func(Info)
	if known.PID != info.PID || known.Start != info.Start {
		fs = append(fs, s.onRun...)
	}
	s.mu.Unlock()
	if len(fs) > 0 {
		s.logf("terminal holder: pid %d answers on %s (protocol %d)", info.PID, s.client.Socket, info.V)
	}
	for _, f := range fs {
		f(info)
	}
	if changed && s.cfg.OnState != nil {
		s.cfg.OnState(st)
	}
}

func (s *Supervisor) other(err error) {
	var ve *VersionError
	v := 0
	if errors.As(err, &ve) {
		v = ve.Holder
	}
	s.mu.Lock()
	s.otherErr = err
	s.mu.Unlock()
	s.set(State{Phase: PhaseOtherVersion, Info: Info{V: v}, Err: err.Error()}, false,
		"terminal holder: %v; it is left running, and no terminal can be made until it has ended", err)
}

func (s *Supervisor) down(why string, started bool) {
	s.set(State{Phase: PhaseDown, Err: why}, started, "terminal holder: no holder answers: %s", why)
}

func (s *Supervisor) set(to State, started bool, format string, args ...any) {
	s.mu.Lock()
	if started {
		s.spaceLocked()
	}
	s.answering = time.Time{}
	was := s.st
	changed := was.Phase != to.Phase || was.Err != to.Err || was.Info != to.Info
	to.Starts, to.NextStart, to.Since = s.st.Starts, s.st.NextStart, was.Since
	if was.Phase != to.Phase {
		to.Since = time.Now()
	}
	s.st = to
	s.mu.Unlock()
	if changed {
		s.logf(format, args...)
	}
	if (changed || started) && s.cfg.OnState != nil {
		s.cfg.OnState(to)
	}
}
