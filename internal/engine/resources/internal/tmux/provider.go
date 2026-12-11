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

// Package tmux is the ADR-0004 §4.1 terminal provider: persistent
// terminals are tmux sessions on a Lem-only server, run by
// lem-tmux.service on a private socket with a Lem-only config (see
// units/). The engine never starts a tmux server: every command carries -N
// (ClientArgs), and an unreachable server is "unavailable", never a reason
// to start one or to end a terminal.
package tmux

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// SessionPrefix is the tmux session name prefix: sessions are "lem-<id>".
const SessionPrefix = "lem-"

// SessionName is a terminal's tmux session name.
func SessionName(id string) string { return SessionPrefix + id }

// exact is the exact-match session target: without '=' tmux prefix-matches,
// and kill-session -t lem-trm_ab killed lem-trm_abc (§4.1.2, T8).
func exact(id string) string { return "=" + SessionName(id) }

// Config is what main supplies.
type Config struct {
	Runner Runner
	Bin    string  // absolute tmux path, for attach argv
	Sock   string  // %t/lem-tmux/tmux.sock; on darwin $LEM_TMUX_SOCK
	User   Account // the engine user's passwd entry
	// Supervisor reports whether a supported supervisor runs the tmux
	// server: a systemd --user manager (SystemdUserRunning) on Linux,
	// launchd on darwin (ADR-0008 §4.1); nil means the platform's check.
	// Without one, terminals are unsupported: there is no setsid fallback
	// (§4.1.1, T35).
	Supervisor func() error
	// BootID reads the kernel boot ID; nil means ReadBootID (/proc on
	// Linux, kern.bootsessionuuid on darwin).
	BootID func() (string, error)
	// Env is the engine's environment, from which the attach client's
	// ForcedEnv is built; nil means os.Environ().
	Env []string
	// CopyInputWindow is how long a copy watch reads the panes after an
	// input (tests shorten it); 0 means CopyInputWindow.
	CopyInputWindow time.Duration
	// CopyDir is the copy watches' FIFO directory, in the engine's own
	// runtime directory (copyDir); "" means DefaultCopyDir(Sock).
	CopyDir string
}

// Provider implements provider.TerminalProvider on tmux.
type Provider struct {
	cfg Config

	mu       sync.Mutex
	seenDead map[string]bool // panes dead at the last Observe (Classify)
	version  string          // tmux -V, once read
	// ctlChecked: the control-mode clients were looked for (sweepCopies).
	ctlChecked bool

	// The copy watches' engine-wide state (copies.go): the tokens the
	// live watches hold, the panes where someone else closed the engine's
	// pipe, and the log of a FIFO directory that fails.
	copyMu      sync.Mutex
	copyLive    map[string]*copyPipe
	copyBackoff map[string]time.Time
	copyLogged  time.Time
	copyQuiet   int
	// copyUnmark: the tokens whose removal from their pane failed when
	// their pipe ended; they stay live (copyLive) until the sweep has taken
	// them off or the pane is gone.
	copyUnmark map[string]*copyPipe
	// copyDirMu orders the checks of the FIFO directory; copySwept: the
	// first one that passed has emptied it. The directory's lock is the
	// process's (copyLocks).
	copyDirMu sync.Mutex
	copySwept bool

	// viewRefusal is the last unaudited-version refusal logged (viewerReadOnly).
	viewRefusal string
}

var _ provider.TerminalProvider = (*Provider)(nil)
var _ provider.TerminalScroller = (*Provider)(nil)
var _ provider.TerminalHistory = (*Provider)(nil)
var _ provider.ViewerGuard = (*Provider)(nil)
var _ provider.ViewSizer = (*Provider)(nil)
var _ provider.TerminalNotifier = (*Provider)(nil)

// New returns a provider. It does not touch tmux.
func New(cfg Config) *Provider {
	if cfg.Supervisor == nil {
		cfg.Supervisor = supervisorRunning
	}
	if cfg.BootID == nil {
		cfg.BootID = ReadBootID
	}
	if cfg.Env == nil {
		cfg.Env = os.Environ()
	}
	if cfg.CopyInputWindow <= 0 {
		cfg.CopyInputWindow = CopyInputWindow
	}
	if cfg.CopyDir == "" {
		cfg.CopyDir = DefaultCopyDir(cfg.Sock)
	}
	return &Provider{cfg: cfg}
}

// SystemdUserRunning reports whether a user manager is running: its
// private socket exists under $XDG_RUNTIME_DIR.
func SystemdUserRunning() error {
	rt := os.Getenv("XDG_RUNTIME_DIR")
	if rt == "" {
		return fmt.Errorf("XDG_RUNTIME_DIR is not set")
	}
	fi, err := os.Stat(filepath.Join(rt, "systemd", "private"))
	if err != nil || fi.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("no user manager socket")
	}
	return nil
}

var versionRe = regexp.MustCompile(`(\d+)\.(\d+)`)

// Capabilities implements TerminalProvider.
func (p *Provider) Capabilities(ctx context.Context) provider.Capabilities {
	c := provider.Capabilities{Provider: "tmux", Has: map[provider.Capability]bool{}}
	if err := p.cfg.Supervisor(); err != nil {
		c.Reason = "systemd --user not running"
		return c
	}
	// The version is read once per process (review 1 N4); a failure is
	// not cached, so a tmux installed later is found.
	p.mu.Lock()
	v := p.version
	p.mu.Unlock()
	if v == "" {
		var err error
		if v, err = p.cfg.Runner.Version(ctx); err != nil {
			c.Reason = "tmux >= 3.2 not found"
			return c
		}
		p.mu.Lock()
		p.version = v
		p.mu.Unlock()
	}
	c.Version = strings.TrimPrefix(v, "tmux ")
	if m := versionRe.FindStringSubmatch(v); m != nil {
		major, _ := strconv.Atoi(m[1])
		minor, _ := strconv.Atoi(m[2])
		if major < 3 || (major == 3 && minor < 2) {
			c.Reason = "tmux >= 3.2 not found"
			return c
		}
	} else if !strings.Contains(v, "master") && !strings.Contains(v, "next") {
		c.Reason = "tmux >= 3.2 not found"
		return c
	}
	c.Available = true
	c.Has[provider.CapTermPersistent] = true
	c.Has[provider.CapTermSurvivesEngineRestart] = true
	return c
}

func (p *Provider) requireAvailable(ctx context.Context) error {
	if c := p.Capabilities(ctx); !c.Available {
		return resource.Errorf(resource.ErrUnsupported, c.Reason, "")
	}
	return nil
}

func unavailable(err error) error {
	return resource.Errorf(resource.ErrUnavailable, "terminal service is unavailable", err.Error())
}

// Create implements TerminalProvider (§4.1.2 Create).
func (p *Provider) Create(ctx context.Context, id string, spec resource.TerminalSpec) (resource.TerminalStatus, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.TerminalStatus{}, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	if spec.Cols < 2 || spec.Cols > 1000 || spec.Rows < 2 || spec.Rows > 1000 {
		return resource.TerminalStatus{}, resource.Errorf(resource.ErrInvalidArgument, "cols and rows must be 2 to 1000", "")
	}
	if err := p.requireAvailable(ctx); err != nil {
		return resource.TerminalStatus{}, err
	}
	cwd, err := ResolveCwd(spec.Cwd, p.cfg.User.UID, p.cfg.User.Home)
	if err != nil {
		return resource.TerminalStatus{}, err
	}
	shell := p.cfg.User.Shell
	if shell == "" || unsafeForTmux(shell) {
		return resource.TerminalStatus{}, resource.Errorf(resource.ErrInternal, "login shell unusable", shell)
	}
	boot, _ := p.cfg.BootID()
	// argv has two elements after "--", so tmux execs the shell directly
	// rather than through sh -c.
	out, err := p.cfg.Runner.Run(ctx, "new-session", "-d", "-P", "-F", createFormat,
		"-s", SessionName(id),
		"-x", strconv.Itoa(int(spec.Cols)), "-y", strconv.Itoa(int(spec.Rows)),
		"-c", cwd, "--", shell, "-l")
	if err != nil {
		if stderrIs(err, "duplicate session") {
			return p.Adopt(ctx, id)
		}
		if Unreachable(err) {
			return resource.TerminalStatus{}, unavailable(err)
		}
		return resource.TerminalStatus{}, resource.Errorf(resource.ErrInternal, "terminal could not be created", err.Error())
	}
	pane, srv, err := ParseCreate(out)
	if err != nil {
		return resource.TerminalStatus{}, resource.Errorf(resource.ErrInternal, "terminal could not be created", err.Error())
	}
	// remain-on-exit on the initial pane only, so its exit code can be
	// read; never globally, so a split that exits simply goes away.
	if _, err := p.cfg.Runner.Run(ctx, "set-option", "-p", "-t", pane, "remain-on-exit", "on"); err != nil {
		log.Printf("tmux: remain-on-exit on %s: %v", pane, err)
	}
	local := &resource.TerminalLocal{Session: SessionName(id), InitialPane: pane, ServerPID: srv.PID, ServerStart: srv.Start, BootID: boot}
	return resource.TerminalStatus{State: resource.TermRunning, Local: local}, nil
}

// observeOnce runs the one observe call. ok=false with err means the
// server could not be reached (or answered in a way that cannot be
// trusted, which is treated the same: no state changes).
func (p *Provider) observeOnce(ctx context.Context) (Server, []Pane, error) {
	out, err := p.cfg.Runner.Run(ctx, observeArgs()...)
	if err != nil && !stderrIs(err, "no current target") {
		return Server{}, nil, unavailable(err)
	}
	srv, panes, perr := ParseObserve(out)
	if perr != nil {
		return Server{}, nil, unavailable(perr)
	}
	if err != nil && len(panes) > 0 {
		return Server{}, nil, unavailable(err)
	}
	return srv, panes, nil
}

// Action is a side effect Observe decided on: killing a dead initial pane
// beside live ones, or a session with no live pane.
type Action struct {
	KillPane    string // pane id
	KillSession string // terminal id
}

// Classify applies the §4.1.2 state rules to one observation. It is pure:
// Observe runs the actions it returns.
//
//   - boot ID differs from the one recorded: lost;
//   - session with at least one live pane: running, never killed; a dead
//     initial pane beside live ones is killed;
//   - session with no live pane: exited with the initial pane's code, and
//     the session is killed;
//   - session absent from a server with the recorded PID and start time:
//     exited, code unknown;
//   - session absent from a different server: lost.
//
// tmux marks a pane dead when its PTY closes, which can be a moment before
// it has reaped the process: pane_dead is 1 while pane_dead_status and
// pane_dead_signal are still empty. A dead initial pane in that state is
// not acted on (the terminal stays running for this pass) unless it was
// already dead in the previous observation (seenDead), so its exit code is
// not lost by killing the session too early.
func Classify(boot string, srv Server, panes []Pane, recorded map[string]resource.TerminalLocal, seenDead map[string]bool) (map[string]resource.TerminalStatus, []Action, []string) {
	bySession := map[string][]Pane{}
	for _, pn := range panes {
		bySession[pn.Session] = append(bySession[pn.Session], pn)
	}
	out := map[string]resource.TerminalStatus{}
	var acts []Action
	for id, l := range recorded {
		if boot != "" && l.BootID != "" && boot != l.BootID {
			out[id] = resource.TerminalStatus{State: resource.TermLost}
			continue
		}
		ps, present := bySession[SessionName(id)]
		if !present {
			if srv.PID == l.ServerPID && srv.Start == l.ServerStart {
				out[id] = resource.TerminalStatus{State: resource.TermExited}
			} else {
				out[id] = resource.TerminalStatus{State: resource.TermLost}
			}
			continue
		}
		live := 0
		var initial *Pane
		for i := range ps {
			if !ps[i].Dead {
				live++
			}
			if ps[i].ID == l.InitialPane {
				initial = &ps[i]
			}
		}
		st := resource.TerminalStatus{State: resource.TermRunning}
		if initial != nil && initial.Dead {
			st.ExitCode = initial.DeadStatus
			if initial.DeadStatus == nil && initial.DeadSignal == nil && !seenDead[initial.ID] {
				out[id] = st // not reaped yet: decide on the next pass
				continue
			}
		}
		if live > 0 {
			if initial != nil && initial.Dead {
				acts = append(acts, Action{KillPane: initial.ID})
			}
		} else {
			st.State = resource.TermExited
			acts = append(acts, Action{KillSession: id})
		}
		out[id] = st
	}
	var orphans []string
	seen := map[string]bool{}
	for name := range bySession {
		id, ok := strings.CutPrefix(name, SessionPrefix)
		if !ok || !resource.ParseID(resource.PrefixTerminal, id) || seen[id] {
			continue
		}
		if _, known := recorded[id]; !known {
			seen[id] = true
			orphans = append(orphans, id)
		}
	}
	return out, acts, orphans
}

// Observe implements TerminalProvider. With tmux unreachable it still
// reports the terminals whose boot ID changed (positive evidence that
// needs no tmux), alongside the unavailable error.
func (p *Provider) Observe(ctx context.Context, recorded map[string]resource.TerminalLocal) (map[string]resource.TerminalStatus, []string, error) {
	boot, _ := p.cfg.BootID()
	srv, panes, err := p.observeOnce(ctx)
	if err != nil {
		lost := map[string]resource.TerminalStatus{}
		for id, l := range recorded {
			if boot != "" && l.BootID != "" && boot != l.BootID {
				lost[id] = resource.TerminalStatus{State: resource.TermLost}
			}
		}
		return lost, nil, err
	}
	p.mu.Lock()
	seen := p.seenDead
	p.seenDead = map[string]bool{}
	for _, pn := range panes {
		if pn.Dead {
			p.seenDead[pn.ID] = true
		}
	}
	p.mu.Unlock()
	out, acts, orphans := Classify(boot, srv, panes, recorded, seen)
	for _, a := range acts {
		var err error
		if a.KillPane != "" {
			_, err = p.cfg.Runner.Run(ctx, "kill-pane", "-t", a.KillPane)
		} else {
			_, err = p.cfg.Runner.Run(ctx, "kill-session", "-t", exact(a.KillSession))
		}
		if err != nil {
			log.Printf("tmux: reconcile %+v: %v", a, err)
		}
	}
	p.sweepCopies(ctx, panes)
	return out, orphans, nil
}

// Stop implements TerminalProvider: kill-session on the exact name; an
// absent session is success.
func (p *Provider) Stop(ctx context.Context, id string) error {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	_, err := p.cfg.Runner.Run(ctx, "kill-session", "-t", exact(id))
	switch {
	case err == nil, stderrIs(err, "can't find session"):
		return nil
	case Unreachable(err):
		return unavailable(err)
	}
	return resource.Errorf(resource.ErrInternal, "terminal could not be stopped", err.Error())
}

// Attach implements TerminalProvider: the forced attach argv (§4.1.3) and
// its explicit environment (§4.1.1).
//
// A view attachment (ADR-0010 §7.2 layer 2) is attach-session -f
// read-only,ignore-size: tmux then runs a key binding for it only if every
// command in it is marked CMD_READONLY (detach-client, list-clients,
// switch-client; from 3.3a, attach-session; from 3.7, copy-mode and
// send-keys; ADR-0010 §16 has the table), and its size never sizes the
// window. Before each one, the server's bindings are hardened (viewerKeys,
// viewerCopyKeys) and checked (viewerUnsafe): no binding in any key table
// may run one of those commands in a form that moves the client, clears
// its read-only flag, touches another client or the shared pane's mode.
// A server whose bindings fail the check gets no view attachment.
func (p *Provider) Attach(ctx context.Context, id string, mode provider.AttachMode) (provider.AttachCommand, error) {
	if mode != provider.AttachControl && mode != provider.AttachView {
		return provider.AttachCommand{}, resource.Errorf(resource.ErrUnsupported, "unknown attach mode", string(mode))
	}
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return provider.AttachCommand{}, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	if err := p.requireAvailable(ctx); err != nil {
		return provider.AttachCommand{}, err
	}
	if _, err := p.cfg.Runner.Run(ctx, "has-session", "-t", exact(id)); err != nil {
		if Unreachable(err) {
			return provider.AttachCommand{}, unavailable(err)
		}
		return provider.AttachCommand{}, resource.Errorf(resource.ErrUnavailable, "terminal session is not running", err.Error())
	}
	if err := p.applyStatus(ctx); err != nil {
		return provider.AttachCommand{}, err
	}
	argv := append([]string{p.cfg.Bin}, ClientArgs(p.cfg.Sock)...)
	argv = append(argv, "attach-session")
	var cols, rows uint16
	if mode == provider.AttachView {
		if err := p.hardenViewers(ctx); err != nil {
			return provider.AttachCommand{}, err
		}
		var err error
		if cols, rows, err = p.viewSize(ctx, id); err != nil {
			return provider.AttachCommand{}, err
		}
		argv = append(argv, "-f", "read-only,ignore-size")
	}
	argv = append(argv, "-t", exact(id))
	// Raw: the client makes its terminal raw once it runs; before then a
	// ^C would end it (provider.AttachCommand.Raw). So what it prints
	// outside its own terminal set-up (a startup error, `[exited]`) has no
	// carriage returns: accepted (docs/fork/UPSTREAM.md).
	cmd := provider.AttachCommand{Argv: argv, Env: AttachEnv(p.cfg.Env), Cols: cols, Rows: rows, Raw: true}
	if mode == provider.AttachControl {
		cmd.HoldInput = p.flushesInput(ctx)
	}
	return cmd, nil
}

// flushesInput reports whether the server is a tmux that discards a
// client terminal's unread input as it attaches: before 3.3
// (provider.AttachCommand.HoldInput). A version that cannot be read is
// taken as not.
func (p *Provider) flushesInput(ctx context.Context) bool {
	v, err := p.cfg.Runner.Run(ctx, "display-message", "-p", "#{version}")
	return err == nil && releaseLess(strings.TrimSpace(v), "3.3")
}

// viewSize is the PTY size a view attachment opens at: the session's
// window, plus the status lines tmux takes from a client's height. tmux
// ignores an ignore-size client only while some client without
// ignore-size is attached to the session (resize.c, ignore_client_size).
// A control-mode client without ignore-size counts for that, so the viewer is then ignored, while the control
// client is itself left out of the size (it set none); with no client of
// either kind, the viewer alone sizes the window. So a viewer could
// otherwise size the owner's window to the guest's browser. Out of
// 2..1000 it is refused: no attachment is better than one that resizes
// the window.
func (p *Provider) viewSize(ctx context.Context, id string) (uint16, uint16, error) {
	out, err := p.cfg.Runner.Run(ctx, "display-message", "-p", "-t", exact(id)+":", "#{window_width} #{window_height} #{status}")
	if err != nil {
		if Unreachable(err) {
			return 0, 0, unavailable(err)
		}
		return 0, 0, resource.Errorf(resource.ErrUnavailable, "view attachment not possible", err.Error())
	}
	cols, rows, ok := parseViewSize(out)
	if !ok {
		return 0, 0, resource.Errorf(resource.ErrUnavailable, "view attachment not possible", "window size: "+strings.TrimSpace(out))
	}
	return cols, rows, nil
}

// ViewSize implements provider.ViewSizer: viewSize, in one tmux call,
// for a well-formed terminal ID.
func (p *Provider) ViewSize(ctx context.Context, id string) (uint16, uint16, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return 0, 0, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	return p.viewSize(ctx, id)
}

// parseViewSize reads "width height status" (status off, on or 2 to 5
// lines) into the PTY's columns and rows, each within 2..1000.
func parseViewSize(out string) (uint16, uint16, bool) {
	f := strings.Fields(out)
	if len(f) != 3 {
		return 0, 0, false
	}
	w, errW := strconv.Atoi(f[0])
	h, errH := strconv.Atoi(f[1])
	if errW != nil || errH != nil {
		return 0, 0, false
	}
	switch f[2] {
	case "off":
	case "on":
		h++
	case "2", "3", "4", "5":
		h += int(f[2][0] - '0')
	default:
		return 0, 0, false
	}
	if w < 2 || w > 1000 || h < 2 || h > 1000 {
		return 0, 0, false
	}
	return uint16(w), uint16(h), true
}

// viewerKeys rebinds the default key bindings a read-only client could
// still run, those whose command is switch-client ((, ) and L in the
// prefix table: previous, next and last session), through if-shell, which
// a read-only client may not run. For everyone else they do what they did
// (PLAN decision 9 keeps tmux's default bindings). The rebind is on the
// whole Lem tmux server, the owner's clients included. units/tmux.conf is
// left as it was, so that an update asks for no terminal server restart:
// the rebind is applied here, before every view attachment.
// Each keeps its default note (-N; list-keys -N, the prefix ? list),
// the same in 3.2a to 3.8.
var viewerKeys = []string{
	"bind-key", "-N", "Switch to previous client", "-T", "prefix", "(", "if-shell", "-F", "1", "switch-client -p", ";",
	"bind-key", "-N", "Switch to next client", "-T", "prefix", ")", "if-shell", "-F", "1", "switch-client -n", ";",
	"bind-key", "-N", "Switch to the last client", "-T", "prefix", "L", "if-shell", "-F", "1", "switch-client -l",
}

// statusOptions are terminal status's options (ADR-0015 §10,
// docs/protocol/terminal-status.md): a title a program sets (OSC 0 or 2)
// goes to every attach client as its window title, and the terminal frame
// shows it on the terminal's tab; only a program's, since tmux names a pane
// after the host until a program sets one, and that is sent as no title.
// And OSC 7501 program status: tmux 3.9 passes a pane's on to a client
// whose terminal has the programstatus feature (the attach client's TERM is
// xterm-256color); tmux 3.8 and older drop OSC 7501 and ignore the name.
//
// They are set on the running Lem tmux server before every attachment, as
// viewerKeys: units/tmux.conf stays v0.1.3's, so an update asks for no
// terminal server restart and never ends a terminal, and a server started
// from an older file gets them all the same. Idempotent: the same three
// values each time, the feature at its own index of terminal-features
// (statusFeature), never appended again. A client reads the features as it
// attaches, so the one attaching next has it.
var statusOptions = []string{
	"set-option", "-g", "set-titles", "on", ";",
	"set-option", "-g", "set-titles-string", statusTitles, ";",
	"set-option", "-s", statusFeature, "xterm*:programstatus",
}

const (
	statusTitles = "#{?#{==:#{pane_title},#{host}},,#{pane_title}}"
	// An index far past tmux's own entries of terminal-features (0 to 2).
	statusFeature = "terminal-features[75]"
)

// applyStatus sets statusOptions on the server. They are display only: a
// server that refuses them still attaches (no title then); one that cannot
// be reached is unavailable, as for any other call.
func (p *Provider) applyStatus(ctx context.Context) error {
	if _, err := p.cfg.Runner.Run(ctx, statusOptions...); err != nil && Unreachable(err) {
		return unavailable(err)
	}
	return nil
}

// hardenViewers reads the server's version (viewerReadOnly: a tmux not
// in viewerAudit gets no view attachment), applies viewerKeys (and, on a
// tmux whose read-only clients may use copy mode, viewerCopyKeys) and then
// refuses (unavailable) if any binding in any key table still runs a
// command viewerUnsafe names: a binding added at run time, say. Three tmux
// calls per view attachment, and up to seven more on tmux 3.7 and later.
func (p *Provider) hardenViewers(ctx context.Context) error {
	ro, err := p.viewerReadOnly(ctx)
	if err != nil {
		return err
	}
	if _, err := p.cfg.Runner.Run(ctx, viewerKeys...); err != nil {
		return viewerFail(err)
	}
	if ro["copy-mode"] || ro["send-keys"] {
		if err := p.viewerCopyKeys(ctx); err != nil {
			return viewerFail(err)
		}
	}
	return p.checkViewers(ctx, ro)
}

func viewerFail(err error) error {
	if Unreachable(err) {
		return unavailable(err)
	}
	return resource.Errorf(resource.ErrUnavailable, "view attachment not possible", err.Error())
}

// viewerReadOnly reads the tmux server's own version (#{version}), each
// time: the tmux binary on PATH (tmux -V, which Capabilities keeps) may
// have been upgraded since the server started, and the server may be
// restarted from a newer one at any time (it exits with its last
// terminal); the engine's check every few seconds (CheckViewers) then
// reads the new one. It returns the server's CMD_READONLY commands
// (viewerAudit), or, for a version not in that table (newer, a build from
// master, one it cannot read), refuses: the reason, which says what to do,
// is logged once per version and kept in the error's detail.
func (p *Provider) viewerReadOnly(ctx context.Context) (map[string]bool, error) {
	out, err := p.cfg.Runner.Run(ctx, "display-message", "-p", "#{version}")
	if err != nil {
		return nil, viewerFail(err)
	}
	ro, why := viewerAudited(out)
	if why == "" {
		return ro, nil
	}
	p.mu.Lock()
	logIt := p.viewRefusal != why
	p.viewRefusal = why
	p.mu.Unlock()
	if logIt {
		log.Printf("tmux: view attachments refused: %s", why)
	}
	return nil, resource.Errorf(resource.ErrUnavailable, "view attachment not possible", why)
}

// viewerCopyTables are the key tables whose default bindings run
// copy-mode or send-keys: viewerCopyKeys rebinds those.
var viewerCopyTables = []string{"prefix", "root", "copy-mode", "copy-mode-vi"}

// viewerCopyKeys rebinds, through if-shell -F 1 (as viewerKeys), every
// binding of viewerCopyTables that runs copy-mode or send-keys (send) as a
// command of its own: from tmux 3.7 both are CMD_READONLY, so a read-only
// client would otherwise put the shared pane into copy mode, scroll it
// and leave it (the owner's view, and the owner's keys then go to copy
// mode). For everyone else the binding does what it did: if-shell runs it
// with the same target and key event. tmux 3.7 has list-keys -F, whose
// key_table, key_string and key_command are separate, so the command is
// taken whole, as tmux prints it to be read again (viewerCopyRebind). A
// binding it cannot pass back unchanged is left; CheckViewers then refuses
// the view attachment.
func (p *Provider) viewerCopyKeys(ctx context.Context) error {
	names, err := p.cfg.Runner.Run(ctx, "list-commands", "-F", "#{command_list_name} #{command_list_alias}")
	if err != nil {
		return err
	}
	commands := map[string]bool{}
	for _, w := range strings.Fields(names) {
		commands[w] = true
	}
	var batch []string
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		_, err := p.cfg.Runner.Run(ctx, batch...)
		batch = batch[:0]
		return err
	}
	size := 0
	for _, table := range viewerCopyTables {
		out, err := p.cfg.Runner.Run(ctx, "list-keys", "-T", table, "-F", viewerCopyFormat)
		if err != nil {
			if stderrIs(err, "table "+table+" doesn't exist") {
				continue // no binding in that table
			}
			return err
		}
		for _, line := range strings.Split(out, "\n") {
			bind, ok := viewerCopyRebind(table, line, commands)
			if !ok {
				continue
			}
			// tmux takes from a client one command line of up to 16 KiB
			// and 1000 arguments (cmd_unpack_argv).
			n := 0
			for _, a := range bind {
				n += len(a) + 1
			}
			if size+n > 8<<10 || len(batch)+len(bind) >= 500 {
				if err := flush(); err != nil {
					return err
				}
				size = 0
			}
			if len(batch) > 0 {
				batch = append(batch, ";")
			}
			batch = append(batch, bind...)
			size += n
		}
	}
	return flush()
}

// viewerCopyFormat is viewerCopyKeys' list-keys -F line: repeat, note,
// key, command. The note is shell-quoted (q:), so it has no blank but an
// escaped one; key_string is a key's name, with no blank.
const viewerCopyFormat = "#{key_repeat} #{q:key_note} #{key_string} #{key_command}"

// viewerCopyRebind is the bind-key that wraps one line of viewerCopyKeys'
// list-keys -F (viewerCopyFormat) through if-shell -F 1, with the same
// note, if that binding runs copy-mode or send-keys as a command of its
// own; commands are the server's command names and aliases.
//
// list-keys prints a binding's commands apart by \; (as a configuration
// file reads them), and if-shell reads its argument as a command line in
// which the separator is ; alone, so each \; that is a word of its own,
// outside quotes and { } (bareWords), becomes ;. But list-keys prints an
// argument that is ; alone (send-keys \; types a semicolon) the same way.
// So a line is rewrapped only if every bare \; is followed by a command's
// name (list-keys prints a command by its name), and none is \;\;; a line
// with a \; that may be inside quotes, or whose command ends in ; (an
// argument ending in ; is a separator to tmux), is left as it is too. A
// line left is refused by CheckViewers: a view attachment fails rather
// than a binding being rewrapped into something else. A one-word command
// gets a trailing blank, so that tmux prints it quoted, never as a bare
// word that viewerUnsafe would read as a command of the binding.
func viewerCopyRebind(table, line string, commands map[string]bool) ([]string, bool) {
	rep, rest, ok := strings.Cut(line, " ")
	if !ok || (rep != "0" && rep != "1") {
		return nil, false
	}
	note, rest, ok := cutQuoted(rest)
	if !ok {
		return nil, false
	}
	key, cmd, ok := strings.Cut(rest, " ")
	if !ok || key == "" || strings.TrimSpace(cmd) == "" || strings.HasSuffix(cmd, ";") {
		return nil, false
	}
	words, ok := bareWords(cmd)
	if !ok || !slices.ContainsFunc(words, isCopyCommand) || !commands[words[0]] {
		return nil, false
	}
	for i, w := range words {
		if w == `\;\;` || w == `\;` && (i+1 == len(words) || !commands[words[i+1]]) {
			return nil, false
		}
	}
	sep := func(w string) bool { return w == `\;` }
	if countFunc(strings.Fields(cmd), sep) != countFunc(words, sep) {
		return nil, false
	}
	// Every \; is a bare word, none next to another (checked above), so
	// each has a blank on both sides; check that each was replaced.
	cmd = strings.ReplaceAll(cmd, ` \; `, " ; ")
	if slices.ContainsFunc(strings.Fields(cmd), sep) {
		return nil, false
	}
	if !strings.Contains(cmd, " ") {
		cmd += " "
	}
	// An argument ending in ; is a separator to tmux unless escaped.
	if strings.HasSuffix(key, ";") {
		key = strings.TrimSuffix(key, ";") + `\;`
	}
	argv := []string{"bind-key"}
	if rep == "1" {
		argv = append(argv, "-r")
	}
	if note != "" {
		argv = append(argv, "-N", note)
	}
	return append(argv, "-T", table, key, "if-shell", "-F", "1", cmd), true
}

// cutQuoted cuts s at its first blank that no backslash escapes and
// returns the part before it unescaped (#{q:...}: a backslash before
// every special character), and the rest.
func cutQuoted(s string) (string, string, bool) {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			if i+1 == len(s) {
				return "", "", false
			}
			i++
			b.WriteByte(s[i])
		case ' ':
			return b.String(), s[i+1:], true
		default:
			b.WriteByte(s[i])
		}
	}
	return "", "", false
}

func countFunc(s []string, f func(string) bool) int {
	n := 0
	for _, w := range s {
		if f(w) {
			n++
		}
	}
	return n
}

func isCopyCommand(w string) bool {
	return w == "copy-mode" || w == "send-keys" || w == "send"
}

// CheckViewers implements provider.ViewerGuard: one list-keys, refused as
// hardenViewers refuses. The engine runs it every few seconds while any
// view attachment is open, so that a binding added mid-share (the owner
// sourcing a tmux.conf whose plugin binds switch-client, say) ends the
// view attachments instead of letting a viewer hop sessions with it.
//
// Each check reads the server's version again (viewerReadOnly), so a
// server restarted from a newer tmux mid-share is checked as that one.
func (p *Provider) CheckViewers(ctx context.Context) error {
	ro, err := p.viewerReadOnly(ctx)
	if err != nil {
		return err
	}
	return p.checkViewers(ctx, ro)
}

// checkViewers is CheckViewers on a server whose read-only commands are ro.
func (p *Provider) checkViewers(ctx context.Context, ro map[string]bool) error {
	out, err := p.cfg.Runner.Run(ctx, "list-keys")
	if err != nil {
		return viewerFail(err)
	}
	if bad := viewerUnsafe(out, ro); bad != "" {
		return resource.Errorf(resource.ErrUnavailable, "view attachment not possible", "a key binding a read-only client can run: "+bad)
	}
	return nil
}

// viewerUnsafe returns the first list-keys line, in any key table, of a
// binding that runs, as any of its commands, one that a read-only client
// may run (CMD_READONLY) in a form that is not harmless; "" if there is
// none. Every table is read, whatever the key-table and prefix options
// name, since either may change at run time.
//
// tmux runs a binding for a read-only client only if all its commands are
// CMD_READONLY; this refuses if any one is, which is stricter. ro is the
// server's CMD_READONLY set (viewerAudit), every command of which is
// refused, but detach-client alone; switch-client, attach-session and
// list-clients are refused on every version. Unsafe:
//
//   - switch-client: moves the client to another session, and -r clears
//     its read-only flag;
//   - attach-session: CMD_READONLY from 3.3a, sets the client's flags
//     (!read-only) or moves it;
//   - list-clients: its -F and -f are formats, which can run #(...), and
//     its output names other clients and their sessions;
//   - detach-client with any argument: -E runs a shell command in the
//     owner's account, -P hangs up the client's parent, -a and -s detach
//     other clients.
//
// From tmux 3.7 (copy-mode and send-keys in ro) also:
//
//   - copy-mode: puts the pane, shared with the owner, into copy mode (the
//     owner's keys then go to copy mode);
//   - send-keys (send): a read-only client may send copy mode's moves,
//     scrolls and cancel (-X), which move or end the owner's copy mode.
//
// detach-client alone (tmux's d) detaches the viewer itself, which is its
// own to end. Commands nested in another's argument (if-shell, display-menu)
// are not commands of the binding: tmux runs them only when that command
// runs, and none of those is CMD_READONLY. Two default lines are harmless
// as they are (viewerHarmless) and are passed whole.
//
// list-keys prints a binding as "bind-key [-r] -T table key cmd args" with
// its commands separated by a lone \; (or \;\; between groups). A lone \;
// that is an argument only makes the next word read as a command, which
// can refuse a safe server but never admit an unsafe one.
//
// list-keys prints the table's name as it is, unescaped, so a name with a
// space shifts the words after it and the command would be read from the
// wrong one. So a line is also refused if one of those commands appears
// anywhere in it as a bare word, outside quotes and { } (bareWords), or
// detach-client followed by a bare word other than \;, and if its quotes
// or braces do not close (review of #190, low (b)).
func viewerUnsafe(listKeys string, ro map[string]bool) string {
	for _, line := range strings.Split(listKeys, "\n") {
		f := strings.Fields(line)
		if len(f) == 0 || viewerHarmless[strings.Join(f, " ")] {
			continue
		}
		words, ok := bareWords(line)
		if !ok {
			return line
		}
		// The word after -T is always the table's name (its first word, if
		// it has blanks), never a command: tables copy-mode and
		// copy-mode-vi carry a command's name.
		table := -1
		if t := slices.Index(f, "-T"); t >= 0 && t+1 < len(f) {
			if j := slices.Index(words, "-T"); j >= 0 && j+1 < len(words) && words[j+1] == f[t+1] {
				table = j + 1
			}
		}
		for i, w := range words {
			if i == table {
				continue
			}
			var args []string
			if i+1 < len(words) && words[i+1] != `\;` && words[i+1] != `\;\;` {
				args = words[i+1 : i+2]
			}
			if viewerCommandUnsafe(w, args, ro) {
				return line
			}
		}
		i := slices.Index(f, "-T")
		if f[0] != "bind-key" || i < 0 || i+3 > len(f) {
			// Not a binding line: refuse rather than skip what was not
			// understood.
			return line
		}
		cmds := f[i+3:]
		for len(cmds) > 0 {
			end := slices.IndexFunc(cmds, func(s string) bool { return s == `\;` || s == `\;\;` })
			if end < 0 {
				end = len(cmds)
			}
			if end > 0 && viewerCommandUnsafe(cmds[0], cmds[1:end], ro) {
				return line
			}
			if end == len(cmds) {
				break
			}
			cmds = cmds[end+1:]
		}
	}
	return ""
}

// bareWords splits a list-keys line into words as tmux's parser reads
// them (split at blanks outside quotes; a backslash escapes the next
// character, except inside single quotes; "{" and "}" words open and close
// a nested command list) and returns, in order and as printed, the words
// that are wholly unquoted and outside any { }. ok is false if a quote is
// left open or the braces do not balance.
func bareWords(line string) (words []string, ok bool) {
	var (
		cur    strings.Builder
		inWord bool
		quoted bool // the word has a quoted part
		q      rune // the open quote, or 0
		esc    bool
		depth  int
	)
	flush := func() bool {
		if !inWord {
			return true
		}
		w, wasQuoted := cur.String(), quoted
		cur.Reset()
		inWord, quoted = false, false
		if wasQuoted {
			return true
		}
		switch w {
		case "{":
			depth++
		case "}":
			depth--
			return depth >= 0
		default:
			if depth == 0 {
				words = append(words, w)
			}
		}
		return true
	}
	for _, r := range line {
		switch {
		case esc:
			esc = false
			cur.WriteRune(r)
		case q != 0:
			if r == '\\' && q == '"' {
				esc = true
			} else if r == q {
				q = 0
			}
			cur.WriteRune(r)
		case r == ' ' || r == '\t':
			if !flush() {
				return nil, false
			}
		case r == '\\':
			esc, inWord = true, true
			cur.WriteRune(r)
		case r == '"' || r == '\'':
			q, quoted, inWord = r, true, true
			cur.WriteRune(r)
		default:
			inWord = true
			cur.WriteRune(r)
		}
	}
	if q != 0 || esc || !flush() || depth != 0 {
		return nil, false
	}
	return words, true
}

// viewerCommandUnsafe is viewerUnsafe's rule for one command, by its name
// or alias, on a server whose CMD_READONLY commands are ro.
func viewerCommandUnsafe(name string, args []string, ro map[string]bool) bool {
	if c, ok := tmuxAliases[name]; ok {
		name = c
	}
	switch name {
	case "switch-client", "attach-session", "list-clients":
		return true
	case "detach-client":
		return len(args) > 0
	}
	return ro[name]
}

// viewerHarmless are default bindings (list-keys' words, joined by one
// space) that run switch-client in a form a read-only client gains
// nothing by, so that viewerUnsafe passes them. Each is matched whole: a
// line with any other word, quote or argument is read as any other.
//
//   - tmux 3.6 and later, a click on the status line: tmux drops every
//     mouse event of a read-only client before it looks up a binding
//     (server_client_key_callback: KEYC_MOUSE with CLIENT_READONLY, "goto
//     out"; so in every version from 3.2a to 3.8), so a viewer never runs
//     it.
//   - tmux 3.8, prefix g: switch-client -T with no other flag only sets
//     the client's own key table for its next key (cmd_switch_client_exec
//     returns right after; -r, read before -T, is not given; no -c, so the
//     viewer's own). The bindings of the move table it selects are read
//     here as every table's are.
//
// A table name with spaces could print another binding as one of these
// words exactly only with no command at all, which runs nothing.
var viewerHarmless = map[string]bool{
	"bind-key -T root MouseDown1Status switch-client -t =": true,
	"bind-key -T prefix g switch-client -T move":           true,
}

// Notify implements provider.TerminalNotifier: display-message on every
// client attached to the session, for a few seconds. The text is reduced
// to notifyText's safe subset, so that nothing in it is a tmux format,
// style or strftime conversion, and it is prefixed, so that it never reads
// as a flag.
func (p *Provider) Notify(ctx context.Context, id, text string) error {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	out, err := p.cfg.Runner.Run(ctx, "list-clients", "-t", exact(id), "-F", "#{client_control_mode} #{client_name}")
	if err != nil {
		return err
	}
	msg := "Lem: " + notifyText(text)
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		// Not a control-mode client: it shows no message.
		c, ok := strings.CutPrefix(line, "0 ")
		if !ok || c == "" {
			continue
		}
		_, err := p.cfg.Runner.Run(ctx, "display-message", "-c", c, "-d", "5000", msg)
		if stderrIs(err, "usage:") {
			// tmux 3.2a (Ubuntu 22.04) parses display-message's -c as a
			// flag with no client. Without -c, the line goes to the client
			// tmux picks, the one used last, whatever its session: possibly
			// another terminal's, whose owner or guest would read who joined
			// this one. So there is no join line on such a tmux; the tab's
			// presence (attached_by) still says who is here.
			return ErrNoNotify
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// ErrNoNotify: this tmux cannot show a line to one client (display-message
// has no -c before 3.3), so Notify showed nothing.
var ErrNoNotify = errors.New("tmux: no join line: display-message -c is not available on this tmux")

// notifyText keeps of text only what display-message shows as itself:
// letters, digits and combining marks, the space, and . , ' " - _ ( ) @ + & :
// ! ? / ; anything else is dropped. display-message's template passes
// through format_expand_time (strftime: %) and format_expand (#{...},
// #(...) runs a shell command), and the status line through format_draw
// (#[...] styles); without # and % none applies, in any tmux version, and
// no doubling rule has to hold. Control characters, bidi overrides and
// other format characters (Unicode Cf), line and paragraph separators go
// too, so the line cannot reorder or hide the text around it (review
// finding 7, #190).
func notifyText(text string) string {
	var b strings.Builder
	for _, r := range text {
		switch {
		case unicode.IsLetter(r), unicode.IsDigit(r), unicode.Is(unicode.Mn, r), unicode.Is(unicode.Mc, r):
		case strings.ContainsRune(" .,'\"-_()@+&:!?/", r):
		case r == '…':
		default:
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// MaxScroll bounds one Scroll, in lines either way (a terminal has at most
// 1000 rows).
const MaxScroll = 1000

// Scroll implements provider.TerminalScroller on the session's active pane,
// in one tmux call. The attach client runs in tmux's alternate screen and,
// with the mouse option off (tmux.conf), a wheel or drag reaches tmux only
// as a mouse report for a program that asked for one; so a touch drag at a
// shell prompt comes here instead, and scrolls the pane's history as tmux's
// own wheel binding would with the mouse on:
//
//   - lines > 0: copy mode with -e (it ends when scrolled back to the
//     bottom), up that many lines; a pane already in a mode scrolls on;
//   - lines < 0: down, in copy mode only;
//   - 0: leaves copy mode (the frame sends it before typed input);
//   - a pane in its alternate screen and in no mode gets Up or Down keys,
//     what xterm sends for a wheel there.
//
// The target is the exact session (§4.1.2); lines is clamped to MaxScroll.
//
// From tmux 3.7, send-keys run from outside tmux with no -c acts for the
// client used last, and refuses keys (not -X) for a read-only one ("client
// is read-only"): a viewer that was used last would stop the owner's
// scroll in an alternate screen. On that error the command runs again with
// -c naming a client of the session that is neither read-only nor in
// control mode (writableClient); with none, the scroll does nothing. Older
// tmux never refuses so, and before 3.4 send-keys has no -c.
func (p *Provider) Scroll(ctx context.Context, id string, lines int) error {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	t := exact(id) + ":"
	_, err := p.cfg.Runner.Run(ctx, scrollArgs(t, "", lines)...)
	if stderrIs(err, "client is read-only") {
		var c string
		if c, err = p.writableClient(ctx, id); err == nil {
			_, err = p.cfg.Runner.Run(ctx, scrollArgs(t, c, lines)...)
		}
	}
	if err != nil && Unreachable(err) {
		return unavailable(err)
	}
	return err
}

// clientNameRe is a tmux client's name as Scroll puts it into a command
// line: a terminal's path (/dev/pts/3), nothing tmux would read as more.
var clientNameRe = regexp.MustCompile(`^/dev/[A-Za-z0-9/._-]+$`)

// writableClient is the name of a client attached to the session that is
// neither read-only nor in control mode, for send-keys -c.
func (p *Provider) writableClient(ctx context.Context, id string) (string, error) {
	out, err := p.cfg.Runner.Run(ctx, "list-clients", "-t", exact(id), "-F", "#{client_readonly}#{client_control_mode} #{client_name}")
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(out, "\n") {
		if c, ok := strings.CutPrefix(line, "00 "); ok && clientNameRe.MatchString(c) {
			return c, nil
		}
	}
	return "", resource.Errorf(resource.ErrUnavailable, "no client that can type is attached", id)
}

// scrollArgs is Scroll's tmux command for pane target t, its send-keys
// acting for client c ("": tmux's choice).
func scrollArgs(t, c string, lines int) []string {
	lines = min(max(lines, -MaxScroll), MaxScroll)
	n := strconv.Itoa(max(lines, -lines))
	send := "send-keys -t " + t
	if c != "" {
		send = "send-keys -c " + c + " -t " + t
	}
	switch {
	case lines > 0:
		return []string{"if-shell", "-F", "-t", t, "#{?pane_in_mode,0,#{alternate_on}}",
			send + " -N " + n + " Up",
			"copy-mode -e -t " + t + " ; send-keys -X -t " + t + " -N " + n + " scroll-up"}
	case lines < 0:
		return []string{"if-shell", "-F", "-t", t, "#{pane_in_mode}",
			"send-keys -X -t " + t + " -N " + n + " scroll-down",
			"if-shell -F -t " + t + " '#{alternate_on}' '" + send + " -N " + n + " Down'"}
	}
	return []string{"if-shell", "-F", "-t", t, "#{pane_in_mode}", "send-keys -X -t " + t + " cancel"}
}

// HistoryMaxBytes bounds one History's capture: the newest bytes are kept
// (10000 lines of history at about 100 bytes a line, escapes included, is
// 1 MB; a pane of long, many-coloured lines would be far more).
const HistoryMaxBytes = 4 << 20

// History implements provider.TerminalHistory on the session's active
// pane, in one tmux call and with a fixed argv: capture-pane -p (to
// stdout) -e (SGR for colours and attributes) -J (wrapped lines joined,
// so the frame wraps them at its own width) -S - (from the start of the
// history) to the end of the screen, then the pane's alternate_on and the
// server's version, last so that a cut keeps them. It changes nothing in the pane: no copy mode, so
// other viewers see nothing of it. capture-pane writes only characters and
// the SGR tmux generates from each cell's attributes; what the program
// wrote (OSC 52, titles, any other escape) is not kept in the grid.
func (p *Provider) History(ctx context.Context, id string) (provider.History, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return provider.History{}, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	out, cut, err := p.cfg.Runner.RunTail(ctx, HistoryMaxBytes, historyArgs(exact(id)+":")...)
	if err != nil {
		if Unreachable(err) {
			return provider.History{}, unavailable(err)
		}
		return provider.History{}, err
	}
	return parseHistory(out, cut)
}

// historyArgs is History's tmux command for pane target t.
func historyArgs(t string) []string {
	return []string{"capture-pane", "-p", "-e", "-J", "-S", "-", "-t", t, ";",
		"display-message", "-p", "-t", t, "#{alternate_on} #{version}"}
}

// parseHistory splits History's output: the lines, then alternate_on and
// the version. A cut output starts mid-line, so its first, partial line
// goes. tmux before 3.3 (3.2a, Ubuntu 22.04's) writes each line of
// capture-pane -J out to the pane's full width, the blanks as spaces (3.3
// stops at the line's last cell used): from its lines, trailing spaces go.
func parseHistory(out []byte, cut bool) (provider.History, error) {
	out = bytes.TrimSuffix(out, []byte("\n"))
	i := bytes.LastIndexByte(out, '\n')
	flag, version, _ := strings.Cut(string(out[i+1:]), " ")
	if flag != "0" && flag != "1" {
		return provider.History{}, resource.Errorf(resource.ErrInternal, "pane history could not be read", "alternate_on "+strconv.Quote(flag))
	}
	if flag == "1" {
		return provider.History{Alt: true}, nil
	}
	text := out[:i+1]
	if cut {
		if j := bytes.IndexByte(text, '\n'); j >= 0 {
			text = text[j+1:]
		} else {
			text = nil
		}
	}
	if releaseLess(version, "3.3") {
		text = trimLines(text)
	}
	return provider.History{Text: text, Cut: cut}, nil
}

// trimLines drops the spaces at the end of each line of b.
func trimLines(b []byte) []byte {
	out := make([]byte, 0, len(b))
	for len(b) > 0 {
		line, rest, nl := bytes.Cut(b, []byte("\n"))
		out = append(out, bytes.TrimRight(line, " ")...)
		if nl {
			out = append(out, '\n')
		}
		b = rest
	}
	return out
}

// AttachEnv is the attach client's ForcedEnv (§4.1.1): TERM=xterm-256color
// plus HOME, PATH, LANG and LC_* from the engine's (the user manager's)
// environment. Nothing else, so no TMUX or TMUX_PANE either.
func AttachEnv(base []string) []string {
	out := []string{"TERM=xterm-256color"}
	for _, kv := range base {
		k, _, _ := strings.Cut(kv, "=")
		if k == "HOME" || k == "PATH" || k == "LANG" || strings.HasPrefix(k, "LC_") {
			out = append(out, kv)
		}
	}
	return out
}

// Adopt implements TerminalProvider: it records the session's first pane
// as its initial pane, with the current server and boot ID.
func (p *Provider) Adopt(ctx context.Context, id string) (resource.TerminalStatus, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.TerminalStatus{}, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	srv, panes, err := p.observeOnce(ctx)
	if err != nil {
		return resource.TerminalStatus{}, err
	}
	for _, pn := range panes {
		if pn.Session != SessionName(id) {
			continue
		}
		boot, _ := p.cfg.BootID()
		l := resource.TerminalLocal{Session: SessionName(id), InitialPane: pn.ID, ServerPID: srv.PID, ServerStart: srv.Start, BootID: boot}
		st, _, _ := Classify(boot, srv, panes, map[string]resource.TerminalLocal{id: l}, nil)
		s := st[id]
		s.Local = &l
		return s, nil
	}
	return resource.TerminalStatus{}, resource.Errorf(resource.ErrNotFound, "no such session", id)
}
