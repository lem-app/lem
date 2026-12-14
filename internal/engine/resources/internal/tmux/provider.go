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

// The engine never starts a tmux server: every command carries -N, and an unreachable
// server is unavailable, never a reason to start one or to end a terminal.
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

const SessionPrefix = "lem-"

func SessionName(id string) string { return SessionPrefix + id }

// Without '=' tmux prefix-matches: kill-session -t lem-trm_ab killed lem-trm_abc.
func exact(id string) string { return "=" + SessionName(id) }

type Config struct {
	Runner Runner
	Bin    string
	Sock   string
	User   Account
	// Without a supervisor terminals are unsupported: there is no setsid fallback.
	Supervisor      func() error
	BootID          func() (string, error)
	Env             []string
	CopyInputWindow time.Duration
	CopyDir         string
}

type Provider struct {
	cfg Config

	mu         sync.Mutex
	seenDead   map[string]bool
	version    string
	ctlChecked bool

	copyMu      sync.Mutex
	copyLive    map[string]*copyPipe
	copyBackoff map[string]time.Time
	copyLogged  time.Time
	copyQuiet   int
	// They stay live until the sweep has taken them off or the pane is gone.
	copyUnmark map[string]*copyPipe
	copyDirMu  sync.Mutex
	copySwept  bool

	viewRefusal string
}

var _ provider.TerminalProvider = (*Provider)(nil)
var _ provider.TerminalScroller = (*Provider)(nil)
var _ provider.TerminalHistory = (*Provider)(nil)
var _ provider.ViewerGuard = (*Provider)(nil)
var _ provider.ViewSizer = (*Provider)(nil)
var _ provider.TerminalNotifier = (*Provider)(nil)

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

func (p *Provider) Capabilities(ctx context.Context) provider.Capabilities {
	c := provider.Capabilities{Provider: "tmux", Has: map[provider.Capability]bool{}}
	if err := p.cfg.Supervisor(); err != nil {
		c.Reason = "systemd --user not running"
		return c
	}
	// A failure is not cached, so a tmux installed later is found.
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
	// Two elements after "--": tmux execs the shell directly, not through sh -c.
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
	// remain-on-exit on the initial pane only, so its exit code can be read; never globally,
	// so a split that exits simply goes away.
	if _, err := p.cfg.Runner.Run(ctx, "set-option", "-p", "-t", pane, "remain-on-exit", "on"); err != nil {
		log.Printf("tmux: remain-on-exit on %s: %v", pane, err)
	}
	local := &resource.TerminalLocal{Session: SessionName(id), InitialPane: pane, ServerPID: srv.PID, ServerStart: srv.Start, BootID: boot}
	return resource.TerminalStatus{State: resource.TermRunning, Local: local}, nil
}

// An answer that cannot be trusted is treated as unreachable: no state changes.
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

type Action struct {
	KillPane    string
	KillSession string
}

// tmux marks a pane dead when its PTY closes, possibly before reaping it: pane_dead_status
// is still empty then. Such an initial pane is acted on only if it was already dead last
// pass, so its exit code is not lost by killing the session too early.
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

// With tmux unreachable it still reports terminals whose boot ID changed.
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

// A view attachment is attach-session -f read-only,ignore-size: tmux runs a binding for it
// only if every command is CMD_READONLY. The bindings are hardened and checked first; a
// server that fails the check gets no view attachment.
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
	// Before the client makes its terminal raw, ^C would end it, so what it prints outside its
	// own set-up has no carriage returns: accepted.
	cmd := provider.AttachCommand{Argv: argv, Env: AttachEnv(p.cfg.Env), Cols: cols, Rows: rows, Raw: true}
	if mode == provider.AttachControl {
		cmd.HoldInput = p.flushesInput(ctx)
	}
	return cmd, nil
}

// tmux before 3.3 discards a client terminal's unread input as it attaches.
func (p *Provider) flushesInput(ctx context.Context) bool {
	v, err := p.cfg.Runner.Run(ctx, "display-message", "-p", "#{version}")
	return err == nil && releaseLess(strings.TrimSpace(v), "3.3")
}

// tmux ignores an ignore-size client only while a client without it is attached; otherwise
// the viewer alone sizes the window, so it would size the owner's to the guest's browser.
// Out of 2..1000 it is refused: no attachment beats one that resizes the window.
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

func (p *Provider) ViewSize(ctx context.Context, id string) (uint16, uint16, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return 0, 0, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	return p.viewSize(ctx, id)
}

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

// (, ) and L run switch-client, which a read-only client may run; wrapped in if-shell, which
// it may not, they work as before for everyone else. Applied before every view attachment,
// not in tmux.conf, so changing it needs no terminal server restart.
var viewerKeys = []string{
	"bind-key", "-N", "Switch to previous client", "-T", "prefix", "(", "if-shell", "-F", "1", "switch-client -p", ";",
	"bind-key", "-N", "Switch to next client", "-T", "prefix", ")", "if-shell", "-F", "1", "switch-client -n", ";",
	"bind-key", "-N", "Switch to the last client", "-T", "prefix", "L", "if-shell", "-F", "1", "switch-client -l",
}

// Set on the running server before every attachment, not in tmux.conf, so changing them
// needs no terminal server restart (which ends every terminal). Idempotent: the feature
// has its own index of terminal-features, never appended again.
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

// Display only: a server that refuses them still attaches.
func (p *Provider) applyStatus(ctx context.Context) error {
	if _, err := p.cfg.Runner.Run(ctx, statusOptions...); err != nil && Unreachable(err) {
		return unavailable(err)
	}
	return nil
}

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

// Read from the server each time: the tmux on PATH may have been upgraded since the server
// started. A version not in viewerAudit is refused.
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

var viewerCopyTables = []string{"prefix", "root", "copy-mode", "copy-mode-vi"}

// From tmux 3.7 copy-mode and send-keys are CMD_READONLY, so a read-only client could put the
// shared pane into copy mode. A binding that cannot be passed back unchanged is left, and
// CheckViewers then refuses the view attachment.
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
				continue
			}
			return err
		}
		for _, line := range strings.Split(out, "\n") {
			bind, ok := viewerCopyRebind(table, line, commands)
			if !ok {
				continue
			}
			// tmux takes from a client one command line of up to 16 KiB and 1000 arguments.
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

const viewerCopyFormat = "#{key_repeat} #{q:key_note} #{key_string} #{key_command}"

// list-keys prints \; both as a separator and as a lone ; argument, so a line is rewrapped
// only if every bare \; is followed by a command name; any doubt leaves it for CheckViewers to
// refuse. A one-word command gets a trailing blank so tmux prints it quoted.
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
	// Each bare \; has a blank on both sides; check that each was replaced.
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

// Run every few seconds while a view attachment is open, so a binding added mid-share ends
// the view attachments instead of letting a viewer hop sessions.
func (p *Provider) CheckViewers(ctx context.Context) error {
	ro, err := p.viewerReadOnly(ctx)
	if err != nil {
		return err
	}
	return p.checkViewers(ctx, ro)
}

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

// Stricter than tmux: refuses if any command is CMD_READONLY, but detach-client alone.
// switch-client moves the client or clears read-only, attach-session sets its flags,
// list-clients formats run #(...), detach-client arguments run a shell or detach others;
// from 3.7 copy-mode and send-keys move the owner's pane. Table names print unescaped, so
// any of these as a bare word anywhere, or unclosed quotes or braces, refuses the line.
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
		// Tables copy-mode and copy-mode-vi carry a command's name: the word after -T is never a command.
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
			// Not a binding line: refuse rather than skip what was not understood.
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

// Split as tmux's parser does: a backslash escapes except in single quotes; { } nest.
func bareWords(line string) (words []string, ok bool) {
	var (
		cur    strings.Builder
		inWord bool
		quoted bool
		q      rune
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

// A status-line click: tmux drops every mouse event of a read-only client before binding
// lookup (3.2a to 3.8). tmux 3.8 prefix g: switch-client -T alone only sets the client's own
// key table. Each is matched whole.
var viewerHarmless = map[string]bool{
	"bind-key -T root MouseDown1Status switch-client -t =": true,
	"bind-key -T prefix g switch-client -T move":           true,
}

// notifyText leaves no tmux format, style or strftime conversion; the prefix keeps the text
// from reading as a flag.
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
		c, ok := strings.CutPrefix(line, "0 ")
		if !ok || c == "" {
			continue
		}
		_, err := p.cfg.Runner.Run(ctx, "display-message", "-c", c, "-d", "5000", msg)
		if stderrIs(err, "usage:") {
			// tmux 3.2a parses display-message's -c as a flag with no client, and without -c the line
			// goes to the client used last, possibly another terminal's: no join line there.
			return ErrNoNotify
		}
		if err != nil {
			return err
		}
	}
	return nil
}

var ErrNoNotify = errors.New("tmux: no join line: display-message -c is not available on this tmux")

// Without # and %, no strftime, format (#(...) runs a shell) or style expansion applies in
// any tmux version. Cf characters and separators go so the line cannot reorder or hide text.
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

const MaxScroll = 1000

// With the mouse option off, a wheel reaches tmux only as a report for a program that asked,
// so a touch drag at a prompt comes here. From 3.7, send-keys without -c acts for the client
// used last and refuses keys for a read-only one: on that error it reruns with a writable -c.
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

// A terminal's path, nothing tmux would read as more on a command line.
var clientNameRe = regexp.MustCompile(`^/dev/[A-Za-z0-9/._-]+$`)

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

const HistoryMaxBytes = 4 << 20

// No copy mode, so other viewers see nothing. capture-pane keeps only characters and its own
// SGR: OSC 52, titles and other escapes the program wrote are not in the grid.
// alternate_on and the version come last so a cut keeps them.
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

func historyArgs(t string) []string {
	return []string{"capture-pane", "-p", "-e", "-J", "-S", "-", "-t", t, ";",
		"display-message", "-p", "-t", t, "#{alternate_on} #{version}"}
}

// A cut output starts mid-line, so its first line goes. tmux before 3.3 pads capture-pane -J
// lines with spaces to the pane's width.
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

// Nothing else, so no TMUX or TMUX_PANE either.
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
