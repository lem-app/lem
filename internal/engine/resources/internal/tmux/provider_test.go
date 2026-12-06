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
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// recorder wraps a Runner and records every argv.
type recorder struct {
	Runner
	mu   sync.Mutex
	args [][]string
}

func (r *recorder) Run(ctx context.Context, args ...string) (string, error) {
	r.mu.Lock()
	r.args = append(r.args, append([]string(nil), args...))
	r.mu.Unlock()
	return r.Runner.Run(ctx, args...)
}

func (r *recorder) RunTail(ctx context.Context, max int, args ...string) ([]byte, bool, error) {
	r.mu.Lock()
	r.args = append(r.args, append([]string(nil), args...))
	r.mu.Unlock()
	return r.Runner.RunTail(ctx, max, args...)
}

func (r *recorder) find(cmd string) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, a := range r.args {
		if len(a) > 0 && a[0] == cmd {
			return a
		}
	}
	return nil
}

type testProv struct {
	*Provider
	rec  *recorder
	boot string
	mu   sync.Mutex
}

func (tp *testProv) setBoot(b string) { tp.mu.Lock(); tp.boot = b; tp.mu.Unlock() }

func newProv(t *testing.T, s *tmuxtest.Server) *testProv {
	t.Helper()
	tp := &testProv{boot: "boot-a"}
	tp.rec = &recorder{Runner: &ExecRunner{Bin: s.Bin, Sock: s.Sock, Env: s.Env()}}
	tp.Provider = New(Config{
		Runner: tp.rec, Bin: s.Bin, Sock: s.Sock,
		User:       Account{UID: uint32(os.Getuid()), Home: s.Home, Shell: "/bin/sh"},
		Supervisor: func() error { return nil },
		BootID:     func() (string, error) { tp.mu.Lock(); defer tp.mu.Unlock(); return tp.boot, nil },
		Env:        s.Env(),
		CopyDir:    s.CopyDir(),
	})
	return tp
}

func newID() string { return resource.NewID(resource.PrefixTerminal, time.Now()) }

var spec = resource.TerminalSpec{Cols: 80, Rows: 24}

func create(t *testing.T, p *testProv, id string) resource.TerminalLocal {
	t.Helper()
	st, err := p.Create(context.Background(), id, spec)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if st.State != resource.TermRunning || st.Local == nil {
		t.Fatalf("create: %+v", st)
	}
	return *st.Local
}

func observe(t *testing.T, p *testProv, rec map[string]resource.TerminalLocal) map[string]resource.TerminalStatus {
	t.Helper()
	st, _, err := p.Observe(context.Background(), rec)
	if err != nil {
		t.Fatalf("observe: %v", err)
	}
	return st
}

func panePID(t *testing.T, s *tmuxtest.Server, pane string) int {
	t.Helper()
	n, err := strconv.Atoi(s.Must(t, "display-message", "-p", "-t", pane, "#{pane_pid}"))
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func alive(pid int) bool { return syscall.Kill(pid, 0) == nil }

func TestCreateIsIdempotentAndUsesExactTargets(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	l := create(t, p, id)
	l2 := create(t, p, id)
	if l.InitialPane != l2.InitialPane {
		t.Fatalf("second create made another session: %+v %+v", l, l2)
	}
	if n := strings.Count(s.Must(t, "list-sessions", "-F", "#{session_name}"), "lem-"+id); n != 1 {
		t.Fatalf("%d sessions", n)
	}
	if got := s.Must(t, "show-options", "-p", "-t", l.InitialPane, "-v", "remain-on-exit"); got != "on" {
		t.Fatalf("remain-on-exit on initial pane = %q", got)
	}
	if got, _ := s.Run("show-options", "-g", "-v", "remain-on-exit"); got == "on" {
		t.Fatal("remain-on-exit must not be global")
	}
	a := p.rec.find("new-session")
	if a[len(a)-3] != "--" || a[len(a)-2] != "/bin/sh" || a[len(a)-1] != "-l" {
		t.Fatalf("argv must be [shell, -l] after --: %v", a)
	}
}

// T8: with only lem-<id>X present, Stop(<id>) returns nil and the other
// session keeps running. Without '=' tmux prefix-matches and kills it.
func TestT8StopUsesExactTarget(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	longer := "lem-" + id + "X"
	s.Must(t, "new-session", "-d", "-s", longer, "--", "/bin/sh", "-l")
	if err := p.Stop(context.Background(), id); err != nil {
		t.Fatalf("Stop of an absent session: %v", err)
	}
	if _, err := s.Run("has-session", "-t", "="+longer); err != nil {
		t.Fatalf("Stop(%s) killed %s: %v", id, longer, err)
	}
	if _, err := p.Attach(context.Background(), id, provider.AttachControl); resource.CodeOf(err) != resource.ErrUnavailable {
		t.Fatalf("Attach to an absent session prefix-matched: %v", err)
	}
}

// T7: the live-pane rule, remain-on-exit on the initial pane only, and the
// absent-with-same-PID rule.
func TestT7LivePaneAndAbsentRules(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	l := create(t, p, id)
	rec := map[string]resource.TerminalLocal{id: l}

	split := s.Must(t, "split-window", "-t", "=lem-"+id+":", "-P", "-F", "#{pane_id}", "--", "sleep", "1000")
	splitPID := panePID(t, s, split)
	s.Must(t, "send-keys", "-t", l.InitialPane, "exit 7", "Enter")
	code := waitDead(t, s, l.InitialPane)
	// Two passes: tmux may mark the pane dead before it has its status,
	// and Classify then waits one pass (TestClassifyWaitsForReap).
	// (The manager keeps an exit code once seen; the second pass no longer
	// has the pane, so it reports none.)
	st := observe(t, p, rec)[id]
	if st.ExitCode == nil {
		st = observe(t, p, rec)[id]
	}
	if st.State != resource.TermRunning || (code != "" && (st.ExitCode == nil || strconv.Itoa(*st.ExitCode) != code)) {
		t.Fatalf("initial shell exited beside a live split: %+v (tmux status %q)", st, code)
	}
	if !alive(splitPID) {
		t.Fatal("the split's process was killed")
	}
	if out := s.Must(t, "list-panes", "-t", "=lem-"+id+":", "-F", "#{pane_id}"); out != split {
		t.Fatalf("dead initial pane not removed: %q", out)
	}
	serverPID := s.PID()
	_ = syscall.Kill(splitPID, syscall.SIGTERM)
	if !tmuxtest.Eventually(3*time.Second, func() bool { _, err := s.Run("has-session", "-t", "=lem-"+id); return err != nil }) {
		t.Fatal("tmux did not destroy the session")
	}
	st = observe(t, p, rec)[id]
	if st.State != resource.TermExited || st.ExitCode != nil || s.PID() != serverPID {
		t.Fatalf("session gone on the same server: %+v", st)
	}

	// kill-session from inside the shell is also exited, never lost.
	id2 := newID()
	l2 := create(t, p, id2)
	s.Must(t, "send-keys", "-t", l2.InitialPane, s.Bin+" kill-session", "Enter")
	if !tmuxtest.Eventually(3*time.Second, func() bool { _, err := s.Run("has-session", "-t", "=lem-"+id2); return err != nil }) {
		t.Fatal("kill-session from inside did not end the session")
	}
	if st := observe(t, p, map[string]resource.TerminalLocal{id2: l2})[id2]; st.State != resource.TermExited {
		t.Fatalf("kill-session from inside: %+v", st)
	}

	// The last live pane exiting leaves a dead initial pane (remain-on-exit):
	// exited with its code, and the session is then killed.
	id3 := newID()
	l3 := create(t, p, id3)
	s.Must(t, "send-keys", "-t", l3.InitialPane, "exit 4", "Enter")
	code = waitDead(t, s, l3.InitialPane)
	rec3 := map[string]resource.TerminalLocal{id3: l3}
	if st = observe(t, p, rec3)[id3]; st.State != resource.TermExited {
		st = observe(t, p, rec3)[id3]
	}
	if st.State != resource.TermExited || (code != "" && (st.ExitCode == nil || strconv.Itoa(*st.ExitCode) != code)) {
		t.Fatalf("no live pane: %+v (tmux status %q)", st, code)
	}
	if _, err := s.Run("has-session", "-t", "=lem-"+id3); err == nil {
		t.Fatal("a session with no live pane was not killed")
	}
}

// waitDead waits for pane to be dead and returns its exit status, or ""
// when tmux has not reaped it (seen on tmux 3.3a in the test container:
// pane_dead 1 with an empty pane_dead_status for seconds).
func waitDead(t *testing.T, s *tmuxtest.Server, pane string) string {
	t.Helper()
	var out string
	if !tmuxtest.Eventually(3*time.Second, func() bool {
		out, _ = s.Run("display-message", "-p", "-t", pane, "#{pane_dead}:#{pane_dead_status}")
		return out != "" && out != "0:"
	}) {
		t.Fatalf("pane %s did not die: %q", pane, out)
	}
	tmuxtest.Eventually(time.Second, func() bool {
		out, _ = s.Run("display-message", "-p", "-t", pane, "#{pane_dead}:#{pane_dead_status}")
		return out != "1:"
	})
	return strings.TrimPrefix(out, "1:")
}

// A pane tmux marks dead before reaping it (no status, no signal yet) is
// not acted on until a later pass, so its exit code is not lost.
func TestClassifyWaitsForReap(t *testing.T) {
	id := newID()
	l := resource.TerminalLocal{InitialPane: "%0", ServerPID: 1, ServerStart: 1}
	srv := Server{PID: 1, Start: 1}
	dead := []Pane{{ID: "%0", Dead: true, Session: "lem-" + id}}
	st, acts, _ := Classify("", srv, dead, map[string]resource.TerminalLocal{id: l}, nil)
	if st[id].State != resource.TermRunning || len(acts) != 0 {
		t.Fatalf("unreaped pane acted on: %+v %+v", st, acts)
	}
	st, acts, _ = Classify("", srv, dead, map[string]resource.TerminalLocal{id: l}, map[string]bool{"%0": true})
	if st[id].State != resource.TermExited || len(acts) != 1 {
		t.Fatalf("pane dead twice: %+v %+v", st, acts)
	}
}

// T5 (provider part): a new boot ID, or a new server without the session,
// is lost.
func TestT5PositiveEvidenceForLost(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	l := create(t, p, id)
	rec := map[string]resource.TerminalLocal{id: l}
	p.setBoot("boot-b")
	if st := observe(t, p, rec)[id]; st.State != resource.TermLost {
		t.Fatalf("boot ID changed: %+v", st)
	}
	p.setBoot("boot-a")
	s.Stop()
	s.StartArgv(t, s.Bin, "-D", "-S", s.Sock, "-f", filepath.Join(s.Dir, "tmux.conf"))
	if st := observe(t, p, rec)[id]; st.State != resource.TermLost {
		t.Fatalf("new server without the session: %+v", st)
	}
}

// T9: with the server down and a canary ~/.tmux.conf, create is
// unavailable, starts no server and touches no canary. Without -N the
// engine's own new-session would start a server that reads ~/.tmux.conf.
func TestT9NeverStartsAServer(t *testing.T) {
	s := tmuxtest.New(t) // not started
	canary := filepath.Join(s.Dir, "canary")
	if err := os.WriteFile(filepath.Join(s.Home, ".tmux.conf"), []byte("run-shell 'touch "+canary+"'\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = s.Run("kill-server") })
	p := newProv(t, s)
	_, err := p.Create(context.Background(), newID(), spec)
	if resource.CodeOf(err) != resource.ErrUnavailable {
		t.Fatalf("create with no server: %v", err)
	}
	time.Sleep(500 * time.Millisecond)
	if _, err := os.Stat(s.Sock); err == nil {
		t.Fatal("a tmux server was started")
	}
	if _, err := os.Stat(canary); err == nil {
		t.Fatal("~/.tmux.conf was read")
	}
	for _, op := range []func() error{
		func() error { _, _, err := p.Observe(context.Background(), nil); return err },
		func() error { return p.Stop(context.Background(), newID()) },
		func() error { _, err := p.Attach(context.Background(), newID(), provider.AttachControl); return err },
	} {
		if resource.CodeOf(op()) != resource.ErrUnavailable {
			t.Fatal("expected unavailable")
		}
	}
	if _, err := os.Stat(s.Sock); err == nil {
		t.Fatal("a tmux server was started")
	}
}

// unitExecStart reads ExecStart from an embedded unit.
func unitExecStart(t *testing.T, name string) []string {
	t.Helper()
	b, err := Units.ReadFile("units/" + name)
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(l, "ExecStart="); ok {
			return strings.Fields(v)
		}
	}
	t.Fatalf("%s has no ExecStart", name)
	return nil
}

// T10: lem-tmux.service's own ExecStart, with a canary ~/.tmux.conf
// planted before the server starts: the Lem config is used and the canary
// is never touched.
func TestT10UnitUsesLemConfig(t *testing.T) {
	s := tmuxtest.New(t)
	runtime := filepath.Join(s.Dir, "run")
	config := filepath.Join(s.Dir, "config")
	for _, d := range []string{filepath.Join(runtime, "lem-tmux"), filepath.Join(config, "lem")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	conf, _ := Units.ReadFile("units/tmux.conf")
	if err := os.WriteFile(filepath.Join(config, "lem", "tmux.conf"), conf, 0o600); err != nil {
		t.Fatal(err)
	}
	canary := filepath.Join(s.Dir, "canary")
	if err := os.WriteFile(filepath.Join(s.Home, ".tmux.conf"), []byte("run-shell 'touch "+canary+"'\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var argv []string
	for _, a := range unitExecStart(t, "lem-tmux.service") {
		a = strings.ReplaceAll(a, "@TMUX_BIN@", s.Bin)
		a = strings.ReplaceAll(a, "%t", runtime)
		a = strings.ReplaceAll(a, "%E", config)
		argv = append(argv, a)
	}
	s.Sock = filepath.Join(runtime, "lem-tmux", "tmux.sock")
	s.StartArgv(t, argv...)
	p := newProv(t, s)
	create(t, p, newID())
	time.Sleep(500 * time.Millisecond)
	if _, err := os.Stat(canary); err == nil {
		t.Fatal("the server read ~/.tmux.conf")
	}
	if got := s.Must(t, "show-options", "-g", "-v", "history-limit"); got != "10000" {
		t.Fatalf("Lem config not applied: history-limit %s", got)
	}
}

// The unit files: no PartOf/BindsTo between the engine and lem-tmux (T4's
// control), separate RuntimeDirectory, -D in the foreground.
func TestUnits(t *testing.T) {
	engine, _ := Units.ReadFile("units/lem-engine.service")
	tm, _ := Units.ReadFile("units/lem-tmux.service")
	for _, bad := range []string{"PartOf=", "BindsTo="} {
		if strings.Contains(string(engine), "\n"+bad) || strings.Contains(string(tm), "\n"+bad) {
			t.Fatalf("units must not use %s", bad)
		}
	}
	// RestartPreventExitStatus=3 4: lem engine run's status for a removed
	// machine (cmd/lem exitRevoked) and for a newer enrollment.json
	// (exitNewerState, ADR-0005 §8.3), which a restart would only repeat;
	// the start limit and the tmux binary are ADR-0005 §12's.
	for _, want := range []string{"Wants=lem-tmux.service", "After=lem-tmux.service", "RuntimeDirectory=lem\n", "RuntimeDirectoryMode=0700",
		"RestartPreventExitStatus=3 4\n", "StartLimitIntervalSec=60\n", "StartLimitBurst=5\n", "Environment=LEM_TMUX_BIN=@TMUX_BIN@\n"} {
		if !strings.Contains(string(engine), want) {
			t.Fatalf("engine unit lacks %q", want)
		}
	}
	for _, want := range []string{"RuntimeDirectory=lem-tmux\n", "RuntimeDirectoryMode=0700", "Restart=on-failure"} {
		if !strings.Contains(string(tm), want) {
			t.Fatalf("tmux unit lacks %q", want)
		}
	}
	if strings.Contains(string(tm), "\nNoNewPrivileges") {
		t.Fatal("lem-tmux.service must not set NoNewPrivileges (it would break sudo in every terminal)")
	}
	if argv := unitExecStart(t, "lem-tmux.service"); argv[1] != "-D" || argv[3] != "%t/lem-tmux/tmux.sock" {
		t.Fatalf("ExecStart %v", argv)
	}
	conf, _ := Units.ReadFile("units/tmux.conf")
	var lines []string
	for _, l := range strings.Split(string(conf), "\n") {
		if l != "" && !strings.HasPrefix(l, "#") {
			lines = append(lines, l)
		}
	}
	if strings.Join(lines, "\n")+"\n" != tmuxtest.Conf {
		t.Fatal("tmuxtest.Conf differs from units/tmux.conf")
	}
	if strings.Contains(string(conf), "remain-on-exit") && !strings.Contains(string(conf), "deliberately not set") {
		t.Fatal("remain-on-exit must not be set globally")
	}
}

// T11: cwd validation, the resolved path passed to tmux, and the passwd
// shell.
func TestT11Cwd(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	base := t.TempDir()
	// #() runs a shell; "cd" takes it to the server's HOME.
	canary := filepath.Join(s.Home, "lemcanary")
	hashDir := filepath.Join(base, "a#(cd && touch lemcanary)")
	semi := filepath.Join(base, "b;")
	semiMid := filepath.Join(base, "c;kill-server")
	for _, d := range []string{hashDir, semi, semiMid} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	ok := filepath.Join(base, "ok")
	_ = os.Mkdir(ok, 0o700)
	toHash := filepath.Join(base, "link-to-hash")
	_ = os.Symlink(hashDir, toHash)
	toRoot := filepath.Join(base, "link-to-root")
	_ = os.Symlink("/", toRoot)
	toOK := filepath.Join(base, "link-to-ok")
	_ = os.Symlink(ok, toOK)

	for _, cwd := range []string{hashDir, semi, semiMid, toHash, toRoot, "relative/dir", filepath.Join(base, "missing")} {
		sp := spec
		sp.Cwd = cwd
		if _, err := p.Create(context.Background(), newID(), sp); resource.CodeOf(err) != resource.ErrInvalidArgument {
			t.Errorf("cwd %q: %v", cwd, err)
		}
	}
	time.Sleep(300 * time.Millisecond)
	if _, err := os.Stat(canary); err == nil {
		t.Fatal("#() in cwd executed")
	}
	if _, err := s.Run("display-message", "-p", "x"); err != nil {
		t.Fatal("a ';' in cwd reached tmux as a command separator")
	}
	sp := spec
	sp.Cwd = toOK
	if _, err := p.Create(context.Background(), newID(), sp); err != nil {
		t.Fatal(err)
	}
	a := p.rec.find("new-session")
	for i := range a {
		if a[i] == "-c" && a[i+1] != ok {
			t.Fatalf("tmux got -c %q, want the resolved %q", a[i+1], ok)
		}
	}
}

// T11 (shell source): with $SHELL=/bin/false the session runs the passwd
// shell.
func TestT11ShellFromPasswd(t *testing.T) {
	s := tmuxtest.Start(t)
	t.Setenv("SHELL", "/bin/false")
	acct, err := LookupAccount(context.Background(), uint32(os.Getuid()))
	if err != nil {
		t.Fatal(err)
	}
	if acct.Shell == "/bin/false" {
		t.Skip("the test user's passwd shell is /bin/false")
	}
	p := newProv(t, s)
	p.cfg.User = Account{UID: acct.UID, Home: s.Home, Shell: acct.Shell}
	id := newID()
	l := create(t, p, id)
	time.Sleep(300 * time.Millisecond)
	if dead := s.Must(t, "display-message", "-p", "-t", l.InitialPane, "#{pane_dead}"); dead != "0" {
		t.Fatal("the session's shell exited: $SHELL was used")
	}
	a := p.rec.find("new-session")
	if a[len(a)-2] != acct.Shell {
		t.Fatalf("shell %q, want passwd's %q", a[len(a)-2], acct.Shell)
	}
}

// T35 (provider part): no systemd --user, or no tmux: unsupported with a
// reason, and nothing is spawned.
func TestT35NoEmulation(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
	p.cfg.Supervisor = SystemdUserRunning
	_, err := p.Create(context.Background(), newID(), spec)
	if resource.CodeOf(err) != resource.ErrUnsupported || !strings.Contains(err.Error(), "systemd --user not running") {
		t.Fatalf("no user manager: %v", err)
	}
	if _, err := p.Attach(context.Background(), newID(), provider.AttachControl); resource.CodeOf(err) != resource.ErrUnsupported {
		t.Fatalf("attach without a user manager: %v", err)
	}
	if p.rec.find("new-session") != nil {
		t.Fatal("new-session ran")
	}
	if c := p.Capabilities(context.Background()); c.Available || c.Reason == "" {
		t.Fatalf("capabilities %+v", c)
	}

	q := newProv(t, s)
	q.rec.Runner = &ExecRunner{Bin: "/nonexistent/tmux", Sock: s.Sock}
	_, err = q.Create(context.Background(), newID(), spec)
	if resource.CodeOf(err) != resource.ErrUnsupported || !strings.Contains(err.Error(), "tmux >= 3.2 not found") {
		t.Fatalf("no tmux: %v", err)
	}
}

func TestCapabilitiesVersionFloor(t *testing.T) {
	for v, ok := range map[string]bool{"tmux 3.3a": true, "tmux 3.2": true, "tmux 3.1c": false, "tmux 2.9": false, "tmux next-3.5": true, "tmux master": true, "garbage": false} {
		p := New(Config{Runner: fakeVersion(v), Supervisor: func() error { return nil }})
		if c := p.Capabilities(context.Background()); c.Available != ok {
			t.Errorf("%q: available=%v", v, c.Available)
		}
	}
}

type fakeVersion string

func (f fakeVersion) Run(context.Context, ...string) (string, error) { return "", nil }
func (f fakeVersion) Version(context.Context) (string, error)        { return string(f), nil }
func (f fakeVersion) RunTail(context.Context, int, ...string) ([]byte, bool, error) {
	return nil, false, nil
}

func TestAttachCommand(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	p.cfg.Env = []string{"HOME=/h", "PATH=/p", "LANG=C.UTF-8", "LC_CTYPE=C.UTF-8", "TMUX=/x,1,0", "SECRET=1", "TERM=dumb"}
	id := newID()
	create(t, p, id)
	cmd, err := p.Attach(context.Background(), id, provider.AttachControl)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{s.Bin, "-N", "-u", "-S", s.Sock, "attach-session", "-t", "=lem-" + id}
	if strings.Join(cmd.Argv, " ") != strings.Join(want, " ") {
		t.Fatalf("argv %v", cmd.Argv)
	}
	if strings.Join(cmd.Env, " ") != "TERM=xterm-256color HOME=/h PATH=/p LANG=C.UTF-8 LC_CTYPE=C.UTF-8" {
		t.Fatalf("env %v", cmd.Env)
	}
	view, err := p.Attach(context.Background(), id, provider.AttachView)
	if err != nil {
		t.Fatal(err)
	}
	want = []string{s.Bin, "-N", "-u", "-S", s.Sock, "attach-session", "-f", "read-only,ignore-size", "-t", "=lem-" + id}
	if strings.Join(view.Argv, " ") != strings.Join(want, " ") {
		t.Fatalf("view argv %v", view.Argv)
	}
	if _, err := p.Attach(context.Background(), id, provider.AttachMode("admin")); resource.CodeOf(err) != resource.ErrUnsupported {
		t.Fatalf("mode admin: %v", err)
	}
}

// Adoption parses names strictly (T38): only lem-trm_<ULID> is an orphan.
func TestT38OrphansAreStrict(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	good := newID()
	for _, n := range []string{"lem-trm_bad", "lem-" + good[:len(good)-1], "lem-other", "lem-" + strings.ToLower(good), "lem-" + good} {
		s.Must(t, "new-session", "-d", "-s", n, "--", "/bin/sh", "-l")
	}
	_, orphans, err := p.Observe(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(orphans) != 1 || orphans[0] != good {
		t.Fatalf("orphans %v, want only %s", orphans, good)
	}
	if out := s.Must(t, "list-sessions", "-F", "#{session_name}"); strings.Count(out, "\n") != 4 {
		t.Fatalf("observe killed an orphan: %q", out)
	}
}
