// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package tmux

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/osc52"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

var _ provider.TerminalCopies = (*Provider)(nil)

// Program copy (ADR-0003 §7, the engine's part). tmux keeps set-clipboard
// off, so it drops a pane's OSC 52 (and must: with it on, tmux answers any
// pane's query from what was copied). The engine reads the panes' raw
// output itself, as a tmux control-mode client of the terminal's session,
// and takes only OSC 52 sets from it (package osc52). Measured on 3.2a,
// 3.3a and 3.5a (implementation notes): %output carries a pane's bytes
// verbatim, OSC 52 included, with set-clipboard off; every pane of the
// session's windows, splits and windows made later included, and no pane
// of another session; the client goes within milliseconds of its stdin
// closing (which the engine never lets it see: WatchCopies); it does not
// change the window size; and tmux keeps nothing and answers nothing for
// it.
//
// tmux escapes every byte it sends a control client with one printf, on
// its one thread, which doubled the tmux server's CPU for a redrawing TUI
// (measured, 3.3a: 9.7% of a core against 20.5% at 500 KB/s) and held up
// the attach clients' output and input behind it. The frame takes a copy
// only within 3 s of the user's input in it (term.js PROGRAM_COPY.window),
// so the watch keeps the panes paused for its client (tmux then discards
// their output for it unescaped) except for CopyInputWindow after an input
// (copyGate).
//
// The client's argv is fixed but for the exact session name of a validated
// terminal ID; the only commands it is ever sent are refresh-client -A
// '%N:pause' and '%N:continue', for a pane ID tmux itself named in a
// %output or %pause.
const (
	// copyFlags: ignore-size, so the client never sizes the window;
	// pause-after=1, so that a pane whose output this client is more than
	// 1 s behind on is paused for it (tmux discards its output for this
	// client, and tells it %pause) rather than buffered without bound
	// (300 s of output, measured at 137 MB for 100 MB printed, without it).
	copyFlags = "ignore-size,pause-after=1"

	// CopyReadRate bounds how fast the engine reads the client, in bytes a
	// second, with CopyReadBurst after a quiet spell. tmux escapes each
	// byte it sends a control client with one printf, on its one thread:
	// reading as fast as tmux writes made a pane printing 100 MB take 3.4
	// times as long (3.3a). At 2 MiB/s, tmux pauses a pane that prints
	// faster for this client, and the same print took 1.25 times as long
	// (1.16 with colours). A copy is at most 137 KB of base64.
	CopyReadRate  = 2 << 20
	CopyReadBurst = 512 << 10

	// ctlLineBuf is the line reader's buffer: a longer %output line is
	// read in pieces, never whole.
	ctlLineBuf = 64 << 10

	// ctlWriteTimeout bounds one command to the client.
	ctlWriteTimeout = 2 * time.Second

	// CopyInputWindow is how long after a user's input the watch reads
	// the panes' output: the frame's 3 s, and a second for the input's and
	// the copy's ways over the network (a copy later than the frame's
	// window is dropped there).
	CopyInputWindow = 4 * time.Second

	// copyOpenWait bounds how long an input waits for tmux to have
	// continued the panes before it goes on to the terminal.
	copyOpenWait = 100 * time.Millisecond

	// copyGatePanes bounds the panes a watch keeps a state for.
	copyGatePanes = 1024

	// copyDrainWait bounds how long an ended watch waits for its keeper,
	// which goes once the server has let the client go.
	copyDrainWait = 5 * time.Second
)

// copyArgs is the control client's argv after the binary.
func copyArgs(sock, id string) []string {
	return append(ClientArgs(sock), "-C", "attach-session", "-f", copyFlags, "-t", exact(id))
}

// errWrongSession: the client was moved to another session (switch-client
// from a pane): it is ended, so no other terminal's copy reaches this one.
var errWrongSession = errors.New("tmux: copy client left its session")

// WatchCopies implements provider.TerminalCopies: it runs one control
// client on the terminal's session until ctx ends or the client does, and
// calls emit with the pane and the base64 of each OSC 52 set any of the
// session's panes writes (osc52.Scanner's rules) while the watch reads
// them: from its start, and from each input given to started's CopyInput,
// for CopyInputWindow. It never starts a server (-N), and holds no copy:
// what emit is not given is gone.
func (p *Provider) WatchCopies(ctx context.Context, id string, started func(provider.CopyInput), emit func(pane string, b64 []byte)) error {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	if !p.CopiesSupported(ctx) {
		return provider.ErrCopiesUnsupported
	}
	// The client is never left to see its stdin end or its stdout break:
	// tmux (3.2 to 3.5) aborts, taking every session with it, when a
	// control client that holds output it has not written sees either
	// while a pane it reads prints ("not enough data", control.c: the
	// pane's next read skips the leaving client and moves its offsets past
	// that output; implementation notes). The server holds the client's
	// stdin and stdout itself, so they must stay whole until the server has
	// let the client go, which it does at once when the client is killed.
	// The engine cannot see to that if it dies (its ends of the pipes close
	// with it), so a keeper does (copyKeeper): a shell that starts the
	// client, holds a copy of the engine's end of each pipe, and when the
	// engine's life pipe ends (the watch ends, or the engine dies) kills
	// the client, reads its stdout to the end (the server has closed its
	// copy) and only then exits, closing the last of them.
	cmd := exec.Command(copyShell, append([]string{"-c", copyKeeper, "lem-copy", p.cfg.Bin}, copyArgs(p.cfg.Sock, id)...)...)
	cmd.Env = AttachEnv(p.cfg.Env)
	var files []*os.File
	closeAll := func() {
		for _, f := range files {
			_ = f.Close()
		}
	}
	pipe := func() (*os.File, *os.File, error) {
		r, w, err := os.Pipe()
		if err == nil {
			files = append(files, r, w)
		}
		return r, w, err
	}
	inR, inW, err := pipe()
	if err != nil {
		return err
	}
	outR, outW, err := pipe()
	if err != nil {
		closeAll()
		return err
	}
	lifeR, lifeW, err := pipe()
	if err != nil {
		closeAll()
		return err
	}
	cmd.Stdin, cmd.Stdout = inR, outW             // stderr: /dev/null
	cmd.ExtraFiles = []*os.File{inW, outR, lifeR} // the keeper's 3, 4 and 5
	// Its own process group, the client's too: a signal to the engine's
	// group (launchd's when the engine exits, a terminal's Ctrl-C) does
	// not reach them; the life pipe ends them. A service manager's cgroup
	// kill still does.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// tmux 3.2 to 3.6 crash on a notification to every control client
	// while one identifies: the client starts only while the engine does
	// nothing that sends one and no client it hung up on is still there,
	// and keeps the others out until it is whole, which its first line
	// shows (fence.go).
	release := p.fence.starting(p.barrier)
	if err := ctx.Err(); err != nil {
		release()
		closeAll()
		return err
	}
	if err := cmd.Start(); err != nil {
		release()
		closeAll()
		return err
	}
	fc := p.fence.client(id)
	_ = inR.Close()
	_ = outW.Close()
	_ = lifeR.Close()
	exited := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		if ps := cmd.ProcessState; ps != nil && !ps.Exited() {
			// The keeper was killed (the OOM killer, a stray kill): its
			// client may live on, and the engine's ends are now the only
			// ones. The engine kills the client (the keeper's group,
			// which cannot be another's while the client is in it) and
			// reads its stdout to the end, as the keeper would have.
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		close(exited)
	}()
	whole := make(chan struct{})
	var wholeOnce sync.Once
	go func() {
		t := time.NewTimer(fenceIdentifyWait)
		defer t.Stop()
		select {
		case <-whole:
		case <-exited:
		case <-ctx.Done():
		case <-t.C:
		}
		release()
	}()
	cr := newCtlReader(SessionName(id), emit, func(line string) error {
		_ = inW.SetWriteDeadline(time.Now().Add(ctlWriteTimeout))
		_, err := io.WriteString(inW, line+"\n")
		return err
	}, p.cfg.CopyInputWindow)
	var stop sync.Once
	// The client's leaving is %client-detached to every control client:
	// it is marked leaving before its kill, and has gone once its stdout
	// has ended, which is once the server has let it go and queued that
	// (fence.go).
	end := func() {
		stop.Do(func() {
			fc.leave()
			_ = lifeW.Close()
		})
	}
	go func() {
		select {
		case <-ctx.Done():
		case <-exited:
		case <-cr.g.failed:
		}
		end()
	}()
	if started != nil {
		started(cr.g)
	}
	// The client's stdout ends once the keeper has killed it and the
	// server has let it go.
	first := &firstRead{r: outR, f: func() { wholeOnce.Do(func() { close(whole) }) }}
	err = cr.run(&rateReader{r: first, rate: CopyReadRate, burst: CopyReadBurst})
	cr.g.stop()
	end()
	// The engine's ends are closed only at the end of the client's
	// stdout, never before (should the keeper be gone, they are the last
	// ones), however long that takes.
	drained := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, outR)
		_ = outR.Close()
		_ = inW.Close()
		close(drained)
	}()
	deadline := time.NewTimer(copyDrainWait)
	defer deadline.Stop()
wait:
	for _, c := range []chan struct{}{drained, exited} {
		select {
		case <-c:
		case <-deadline.C:
			break wait
		}
	}
	fc.goneNow()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if gerr := cr.g.failure(); gerr != nil {
		return gerr
	}
	if err == nil || errors.Is(err, io.EOF) || errors.Is(err, os.ErrClosed) {
		return fmt.Errorf("tmux: copy client ended")
	}
	return err
}

// firstRead calls f at its first read that returns bytes or an error: for
// the copy client's stdout, the first line tmux writes it, which it can
// only once the client is whole (fence.go), or its end.
type firstRead struct {
	r io.Reader
	f func()
}

func (fr *firstRead) Read(p []byte) (int, error) {
	n, err := fr.r.Read(p)
	if n > 0 || err != nil {
		fr.f()
	}
	return n, err
}

// rateReadMin is the least a rateReader reads at once, when the caller
// asks for that much: once the bucket is empty it waits for this many
// tokens rather than reading the few that came in since its last read
// (which, at 2 MiB/s, is a read of two bytes every microsecond: a core).
const rateReadMin = 8 << 10

// rateReader reads at most rate bytes a second (a token bucket of burst).
type rateReader struct {
	r      io.Reader
	rate   int
	burst  int
	tokens float64
	last   time.Time
}

func (rr *rateReader) refill() {
	now := time.Now()
	if rr.last.IsZero() {
		rr.tokens = float64(rr.burst)
	} else {
		rr.tokens = min(float64(rr.burst), rr.tokens+now.Sub(rr.last).Seconds()*float64(rr.rate))
	}
	rr.last = now
}

func (rr *rateReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	want := float64(min(len(p), rateReadMin, rr.burst))
	for rr.refill(); rr.tokens < want; rr.refill() {
		wait := time.Duration((want - rr.tokens) / float64(rr.rate) * float64(time.Second))
		time.Sleep(max(wait, time.Millisecond))
	}
	n := min(len(p), int(rr.tokens), 32<<10)
	n, err := rr.r.Read(p[:n])
	rr.tokens -= float64(n)
	return n, err
}

// copyShell runs copyKeeper.
const copyShell = "/bin/sh"

// copyKeeper is the copy client's keeper (WatchCopies), run as copyShell -c
// copyKeeper lem-copy <tmux> <args...>. Its stdin and stdout are the
// client's, which it passes on (an asynchronous command's stdin would be
// /dev/null otherwise) and closes, so that a client that leaves by itself
// ends the engine's read; 3 and 4 are the engine's ends of them, which it
// holds and does not pass on; 5 is the engine's life pipe, which ends
// when the watch ends or the engine dies. It ignores the signals a
// service manager stops the engine's processes with, from its first line:
// it must outlive the client (which takes them again, in a subshell that
// then becomes the client, so $! is the client, and leaves cleanly), and
// goes once the server lets the client go.
const copyKeeper = `trap '' HUP INT TERM
exec 6<&0
(trap - HUP INT TERM; exec "$@" <&6 3>&- 4>&- 5<&- 6<&-) &
c=$!
exec 0<&- 1>&- 6<&-
read -r _ <&5
kill -9 "$c" 2>/dev/null
wait "$c"
exec 5<&-
while read -r _; do :; done <&4
`

// ctlReader parses the client's output: %output and %extended-output
// lines (the pane's bytes, octal-escaped below 0x20 and for '\'), read in
// pieces, into one osc52.Extractor; %pause, %session-changed, and the
// %begin/%end blocks of command replies. Nothing it reads is logged or
// kept beyond the Extractor's bounded state.
type ctlReader struct {
	session  string
	emit     func(pane string, b64 []byte)
	g        *copyGate
	emitHere func(b64 []byte) // emit for the pane being read

	x       *osc52.Extractor
	ready   bool // a %session-changed has named this session
	inBlock bool // between %begin and %end or %error

	mid  bool   // inside a line already partly read
	pane string // the pane whose data the rest of this line is, or ""
	oct  int    // octal digits pending (0: none; 1..3 after a '\')
	ov   byte
	out  []byte
}

// newCtlReader reads a control client whose commands go by send; its gate
// is open for window from now.
func newCtlReader(session string, emit func(pane string, b64 []byte), send func(string) error, window time.Duration) *ctlReader {
	cr := &ctlReader{session: session, emit: emit, g: newCopyGate(send, window), x: osc52.NewExtractor(), out: make([]byte, 0, ctlLineBuf)}
	cr.emitHere = func(b64 []byte) { cr.emit(cr.pane, b64) }
	return cr
}

func (cr *ctlReader) run(r io.Reader) error {
	defer cr.g.stop()
	br := bufio.NewReaderSize(r, ctlLineBuf)
	for {
		b, err := br.ReadSlice('\n')
		if len(b) > 0 {
			if perr := cr.piece(b, err == nil); perr != nil {
				return perr
			}
		}
		if gerr := cr.g.failure(); gerr != nil {
			return gerr
		}
		if err != nil && err != bufio.ErrBufferFull {
			return err
		}
	}
}

// paneID parses "%<digits>" at the start of b, returning it and the rest.
func paneID(b []byte) (string, []byte, bool) {
	if len(b) < 2 || b[0] != '%' {
		return "", nil, false
	}
	i := 1
	for i < len(b) && i <= 10 && b[i] >= '0' && b[i] <= '9' {
		i++
	}
	if i == 1 || (i < len(b) && b[i] != ' ' && b[i] != '\n') {
		return "", nil, false
	}
	return string(b[:i]), b[i:], true
}

// piece handles one slice of a line; end says the slice ends the line.
func (cr *ctlReader) piece(b []byte, end bool) error {
	if end {
		b = b[:len(b)-1]
	}
	if cr.mid {
		if cr.pane != "" {
			cr.data(b)
		}
	} else if err := cr.lineStart(b, end); err != nil {
		return err
	}
	cr.mid = !end
	if end {
		cr.pane, cr.oct = "", 0
	}
	return nil
}

func (cr *ctlReader) lineStart(b []byte, whole bool) error {
	cr.pane, cr.oct = "", 0
	switch {
	case bytes.HasPrefix(b, []byte("%output ")):
		if id, rest, ok := paneID(b[len("%output "):]); ok && cr.ready && !cr.inBlock && len(rest) > 0 {
			cr.pane = id
			cr.data(rest[1:])
			return cr.g.output(id)
		}
	case bytes.HasPrefix(b, []byte("%extended-output ")):
		id, rest, ok := paneID(b[len("%extended-output "):])
		if !ok || !cr.ready || cr.inBlock {
			return nil
		}
		if i := bytes.Index(rest, []byte(" : ")); i >= 0 {
			cr.pane = id
			cr.data(rest[i+3:])
			return cr.g.output(id)
		}
	case !whole:
		// Any other line is short; a long one is not ours to read.
	case bytes.HasPrefix(b, []byte("%begin ")):
		cr.inBlock = true
	case bytes.HasPrefix(b, []byte("%end ")), bytes.HasPrefix(b, []byte("%error ")):
		cr.inBlock = false
		// %end <time> <number> <flags>: flags 1 is the reply to a command
		// this client sent (0, to the attach-session it started with).
		if bytes.HasSuffix(b, []byte(" 1")) {
			cr.g.replied()
		}
	case cr.inBlock:
	case bytes.HasPrefix(b, []byte("%session-changed ")):
		// %session-changed $<id> <name>
		f := bytes.SplitN(b, []byte(" "), 3)
		if len(f) != 3 || string(f[2]) != cr.session {
			return errWrongSession
		}
		cr.ready = true
	case bytes.HasPrefix(b, []byte("%pause ")):
		// The pane is paused for this client: the gate closed, or the
		// client fell 1 s behind on it. tmux discarded what it had not
		// sent, so any set in progress is cut. The gate continues it from
		// now, at once while open.
		id, rest, ok := paneID(b[len("%pause "):])
		if !ok || len(rest) != 0 {
			return nil
		}
		cr.x.Reset(id)
		return cr.g.paused(id)
	}
	return nil
}

// copyGate keeps a watch's panes paused for its client except for a while
// after a user's input (provider.CopyInput), so that tmux escapes and sends
// their output to it only then. It knows the panes tmux named in %output
// and %pause, and their state for the client as it last asked: a pane
// paused (by the gate, or by tmux for a client 1 s behind) is continued
// when the gate opens or, while it is open, at once; a pane that prints
// while the gate is closed is paused (what it printed before tmux took
// the pause is still read: copies from it are handed on as ever, and the
// frame, past its window, drops them). Commands are sent in order, under
// mu, so tmux applies them in the order of the states recorded here.
type copyGate struct {
	send   func(string) error
	window time.Duration

	mu      sync.Mutex
	open    bool
	until   time.Time
	timer   *time.Timer
	panes   map[string]bool // pane ID: paused for the client
	sent    uint64          // commands sent
	done    uint64          // their replies read (they come in order)
	opened  uint64          // sent once the last opening's continues were
	ack     chan struct{}   // closed and replaced as done moves
	stopped bool
	err     error         // the first failed send: no more are tried
	failed  chan struct{} // closed with err
}

var _ provider.CopyInput = (*copyGate)(nil)

// newCopyGate is open for window from now: an attachment has just come.
func newCopyGate(send func(string) error, window time.Duration) *copyGate {
	g := &copyGate{send: send, window: window, open: true, until: time.Now().Add(window),
		panes: map[string]bool{}, ack: make(chan struct{}), failed: make(chan struct{})}
	g.timer = time.AfterFunc(window, g.tick)
	return g
}

// sendLocked sends one command. The first that fails is kept, and no
// more are tried: the reader returns it (failure), so the watch ends and
// starts again with a fresh gate, and nothing waits on a broken client
// with the lock held for more than one write's deadline.
func (g *copyGate) sendLocked(pane, state string) error {
	if g.err != nil {
		return g.err
	}
	g.sent++
	if err := g.send("refresh-client -A '" + pane + ":" + state + "'"); err != nil {
		g.err = fmt.Errorf("tmux: copy client command: %w", err)
		close(g.failed)
	}
	return g.err
}

// failure is the first failed send's error, or nil.
func (g *copyGate) failure() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.err
}

// track records pane (as paused or not); at copyGatePanes, another goes,
// continued if paused, so no pane stays paused unknown.
func (g *copyGate) track(pane string, paused bool) {
	if _, ok := g.panes[pane]; !ok && len(g.panes) >= copyGatePanes {
		for p, wasPaused := range g.panes {
			delete(g.panes, p)
			if wasPaused {
				_ = g.sendLocked(p, "continue")
			}
			break
		}
	}
	g.panes[pane] = paused
}

// output: tmux sent pane's output. Closed, the pane is paused.
func (g *copyGate) output(pane string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if paused, ok := g.panes[pane]; ok && (paused || g.open) {
		return nil
	}
	if g.open || g.stopped {
		g.track(pane, false)
		return nil
	}
	g.track(pane, true)
	return g.sendLocked(pane, "pause")
}

// paused: tmux paused pane for the client. Open, it is continued.
func (g *copyGate) paused(pane string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.open || g.stopped {
		g.track(pane, true)
		return nil
	}
	g.track(pane, false)
	return g.sendLocked(pane, "continue")
}

// replied: a reply to one of the gate's commands was read.
func (g *copyGate) replied() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.done++
	close(g.ack)
	g.ack = make(chan struct{})
}

// Input implements provider.CopyInput: the gate is open for window from
// now. Opening, it continues the paused panes; and it waits (copyOpenWait
// at most) for tmux's replies to the last opening's continues, whoever's
// input opened it, so that the input's echo and whatever the program
// writes on it, a copy, come after them.
func (g *copyGate) Input() {
	g.mu.Lock()
	if g.stopped || g.err != nil {
		g.mu.Unlock()
		return
	}
	g.until = time.Now().Add(g.window)
	if !g.open {
		g.open = true
		g.timer.Reset(g.window)
		for p, paused := range g.panes {
			if paused {
				g.panes[p] = false
				if g.sendLocked(p, "continue") != nil {
					break
				}
			}
		}
		g.opened = g.sent
	}
	target := g.opened
	if g.done >= target {
		g.mu.Unlock()
		return
	}
	g.mu.Unlock()
	wait := time.NewTimer(copyOpenWait)
	defer wait.Stop()
	for {
		g.mu.Lock()
		done, ack := g.done >= target || g.stopped || g.err != nil, g.ack
		g.mu.Unlock()
		if done {
			return
		}
		select {
		case <-ack:
		case <-g.failed:
			return
		case <-wait.C:
			return
		}
	}
}

// tick closes the gate once window has passed since the last input: every
// pane known to print is paused.
func (g *copyGate) tick() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.stopped || !g.open {
		return
	}
	if d := time.Until(g.until); d > 0 {
		g.timer.Reset(d)
		return
	}
	g.open = false
	for p, paused := range g.panes {
		if !paused {
			g.panes[p] = true
			if g.sendLocked(p, "pause") != nil {
				return
			}
		}
	}
}

// stop ends the gate with its watch.
func (g *copyGate) stop() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.stopped = true
	g.timer.Stop()
}

// data unescapes a piece of a pane's output and scans it.
func (cr *ctlReader) data(b []byte) {
	out := cr.out[:0]
	for _, c := range b {
		switch {
		case cr.oct > 0:
			if c < '0' || c > '7' {
				// Not tmux's escape: take it as it came.
				cr.oct = 0
				out = append(out, c)
				continue
			}
			cr.ov = cr.ov<<3 | (c - '0')
			if cr.oct++; cr.oct == 4 {
				out = append(out, cr.ov)
				cr.oct = 0
			}
		case c == '\\':
			cr.oct, cr.ov = 1, 0
		default:
			out = append(out, c)
		}
		if len(out) == cap(out) {
			cr.x.Feed(cr.pane, out, cr.emitHere)
			out = out[:0]
		}
	}
	if len(out) > 0 {
		cr.x.Feed(cr.pane, out, cr.emitHere)
	}
	cr.out = out[:0]
}

// CopiesSupported implements provider.TerminalCopies: false on a tmux
// older than 3.2, whose control mode has no pause-after (without it tmux
// holds up to 300 s of a pane's output for the client). The version is
// read once per process, as Capabilities reads it (a failure is not kept).
// A version it cannot read (a build from source) is tried: a client that
// fails is retried with backoff, as any failure.
func (p *Provider) CopiesSupported(ctx context.Context) bool {
	p.mu.Lock()
	v := p.version
	p.mu.Unlock()
	if v == "" {
		var err error
		if v, err = p.cfg.Runner.Version(ctx); err != nil {
			return false
		}
		p.mu.Lock()
		p.version = v
		p.mu.Unlock()
	}
	return copiesVersionOK(v)
}

func copiesVersionOK(v string) bool {
	m := versionRe.FindStringSubmatch(v)
	if m == nil {
		return true
	}
	major, _ := strconv.Atoi(m[1])
	minor, _ := strconv.Atoi(m[2])
	return major > 3 || major == 3 && minor >= 2
}

// visibleFormat is list-panes' line for each pane of the current window.
const visibleFormat = "#{pane_id} #{pane_active} #{window_zoomed_flag}"

// PaneVisible implements provider.TerminalCopies: one list-panes of the
// session's current window (the exact session, then ":"), with a fixed
// argv; pane is visible if it is listed there and no other pane of the
// window is zoomed. A pane ID not in tmux's form is refused.
func (p *Provider) PaneVisible(ctx context.Context, id, pane string) (bool, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return false, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	if got, rest, ok := paneID([]byte(pane)); !ok || got != pane || len(rest) != 0 {
		return false, resource.Errorf(resource.ErrInvalidArgument, "bad pane id", "")
	}
	out, err := p.cfg.Runner.Run(ctx, visibleArgs(id)...)
	if err != nil {
		return false, err
	}
	return paneVisible(out, pane), nil
}

func visibleArgs(id string) []string {
	return []string{"list-panes", "-t", exact(id) + ":", "-F", visibleFormat}
}

func paneVisible(out, pane string) bool {
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) == 3 && f[0] == pane {
			return f[2] == "0" || f[1] == "1"
		}
	}
	return false
}
