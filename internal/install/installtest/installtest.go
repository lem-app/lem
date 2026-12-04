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

// Package installtest is a fake machine for installer tests: a temporary
// HOME and XDG layout, a fake user manager that "runs" whatever
// current/lem points at, a fake /proc, clock, prompter, tmux and enroller.
// Nothing in it executes a command or touches a path outside the test's
// temporary directories (ADR-0005 §11.1), and its init panics outside a
// test binary.
package installtest

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
)

func init() {
	if !testing.Testing() {
		panic("installtest is for tests only")
	}
}

// Engine is how a fake engine of one version behaves once started.
type Engine struct {
	Connects   bool // writes a connected status.json with its pid
	Silent     bool // writes no status.json at all
	CrashLoop  bool // never stays up
	ExitStatus int  // exits at once with this status (3: revoked)
	// BootsOut (Launchd only, with ExitStatus): the engine boots its own
	// job out as it exits, as a revoked engine does (F9): no row is left.
	BootsOut bool
	// OnStart runs when it starts, with the state directory and its pid
	// (to migrate files, or plant a status).
	OnStart func(state string, pid int)
	// RespawnEvery (Launchd only): the engine exits and KeepAlive respawns
	// it under a new PID this often, so a look every second sees a PID
	// almost always, but never the same one for long.
	RespawnEvery time.Duration
}

type unit struct {
	active     string
	enabled    bool
	pid        int
	start      time.Time
	restarts   int
	respawn    time.Duration // Engine.RespawnEvery of the running version
	code, exit int
	version    string
	crashes    int  // failed starts since the last good start or reset-failed
	limitHit   bool // the start limit tripped: starts refused until reset-failed
}

// StartLimitBurst is the fake's start limit, as the engine unit sets it.
const StartLimitBurst = 5

// Systemd is a fake user manager.
type Systemd struct {
	mu      sync.Mutex
	m       *Machine
	units   map[string]*unit
	nextPID int

	State     string            // is-system-running; default "running"
	Env       map[string]string // show-environment; default the machine's
	Behave    func(version string) Engine
	VerifyErr error
	LingerOn  bool
	LingerErr error
	// KillHard makes the next stop of the engine leave its status.json as
	// it was (a SIGKILL after TimeoutStopSec: a stale "connected").
	KillHard bool
	// OnStop runs when the engine unit is stopped, with the version it ran
	// (a restart systemd had in flight that completes first).
	OnStop    func(version string)
	Calls     []string
	Transient [][]string
	Verified  [][]byte // the unit files given to Verify
	// VerifyRuntimeDirs are the runtime directories Verify was given.
	VerifyRuntimeDirs []string
	// Launchd gives the fake launchd's semantics (ADR-0008 §6.1, P2.5),
	// for a darwin layout: "enabled" is loaded (bootstrapped); a bootstrap
	// needs the plist in place and runs the program the plist names, not
	// current/lem; Stop and Restart boot the job out (Restart bootstraps it
	// again, re-reading the plist); EnableNow leaves a loaded job alone;
	// there is no "failed", no start limit, no restart counter, and
	// reset-failed and daemon-reload do nothing. An engine that exits is a
	// row without a PID: "inactive" after status 0, "activating" otherwise
	// (KeepAlive respawns it).
	Launchd bool
	// BootstrapErr fails launchctl bootstrap of a job (Launchd only).
	BootstrapErr map[string]error
	// ShowErr fails Show of a unit (launchctl list unreadable).
	ShowErr map[string]error
}

func (s *Systemd) call(format string, args ...any) {
	s.Calls = append(s.Calls, fmt.Sprintf(format, args...))
}

func (s *Systemd) u(name string) *unit {
	if s.units[name] == nil {
		s.units[name] = &unit{active: "inactive"}
	}
	return s.units[name]
}

func (s *Systemd) IsSystemRunning(context.Context) (string, error) {
	return s.State, nil
}

func (s *Systemd) Environment(context.Context) (map[string]string, error) {
	return s.Env, nil
}

func (s *Systemd) DaemonReload(context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.call("daemon-reload")
	return nil
}

func (s *Systemd) EnableNow(_ context.Context, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.call("enable --now %s", name)
	u := s.u(name)
	if s.Launchd {
		if u.enabled {
			return nil // loaded: launchctl print exits 0, nothing is done
		}
		return s.bootstrap(name)
	}
	u.enabled = true
	if u.active != "active" {
		return s.start(name)
	}
	return nil
}

func (s *Systemd) DisableNow(_ context.Context, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.call("disable --now %s", name)
	s.u(name).enabled = false
	s.stop(name)
	return nil
}

// bootstrap is launchctl bootstrap: the plist must be in place, and the
// job runs what it names.
func (s *Systemd) bootstrap(name string) error {
	u := s.u(name)
	if u.enabled {
		return fmt.Errorf("launchctl bootstrap %s exited 5: already loaded", name)
	}
	if err := s.BootstrapErr[name]; err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(s.m.L.UnitDir(), name)); err != nil {
		return fmt.Errorf("launchctl bootstrap %s exited 5: %w", name, err)
	}
	u.enabled = true
	return s.start(name)
}

func (s *Systemd) Start(_ context.Context, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.call("start %s", name)
	if s.Launchd && !s.u(name).enabled {
		return s.bootstrap(name)
	}
	if s.u(name).active == "active" {
		return nil
	}
	return s.start(name)
}

func (s *Systemd) Stop(_ context.Context, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.call("stop %s", name)
	s.stop(name)
	if s.Launchd {
		s.u(name).enabled = false // booted out
	}
	return nil
}

func (s *Systemd) Restart(_ context.Context, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.call("restart %s", name)
	s.stop(name)
	if s.Launchd {
		s.u(name).enabled = false
		return s.bootstrap(name)
	}
	return s.start(name)
}

func (s *Systemd) ResetFailed(_ context.Context, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.call("reset-failed %s", name)
	if s.Launchd {
		return nil
	}
	u := s.u(name)
	if u.active == "failed" {
		u.active = "inactive"
	}
	u.limitHit, u.crashes = false, 0
	return nil
}

// isEngine: the engine's unit, or on a darwin layout its LaunchAgent plist.
func isEngine(name string) bool { return name == "lem-engine.service" || name == "gg.lem.engine.plist" }

func (s *Systemd) stop(name string) {
	u := s.u(name)
	if isEngine(name) && s.OnStop != nil && u.active != "inactive" {
		s.OnStop(u.version)
	}
	if u.active == "active" && isEngine(name) && !s.KillHard {
		s.m.WriteStatus(u.pid, "stopped", s.m.Clock.Now())
	}
	if isEngine(name) {
		s.KillHard = false
	}
	if u.pid != 0 {
		delete(s.m.Host.Exes, u.pid)
	}
	u.active, u.pid = "inactive", 0
}

// start runs a unit: the engine runs whatever current/lem points at now.
func (s *Systemd) start(name string) error {
	u := s.u(name)
	if u.limitHit {
		return fmt.Errorf("job for %s failed: start request repeated too quickly", name)
	}
	s.nextPID++
	u.pid, u.start, u.active, u.code, u.exit = 1000+s.nextPID, s.m.Clock.Now(), "active", 0, 0
	if !isEngine(name) {
		return nil
	}
	exe := ""
	if s.Launchd {
		// launchd runs the plist's ProgramArguments[0] as given.
		v, path, err := s.plistProgram(name)
		if err != nil {
			u.active, u.pid = "inactive", 0
			return err
		}
		u.version, exe = v, path
	} else {
		cur, err := os.Readlink(filepath.Join(s.m.L.Lib(), "current"))
		if err != nil {
			u.active, u.pid = "failed", 0
			return nil
		}
		u.version, exe = cur, filepath.Join(s.m.L.Lib(), cur, "lem")
	}
	cur := u.version
	s.m.Host.Exes[u.pid] = exe
	b := Engine{Connects: true}
	if s.Behave != nil {
		b = s.Behave(cur)
	}
	s.m.writeState(cur)
	if b.OnStart != nil {
		b.OnStart(s.m.L.StateDir(), u.pid)
	}
	u.respawn = 0
	if s.Launchd {
		u.respawn = b.RespawnEvery
	}
	switch {
	case s.Launchd && (b.ExitStatus != 0 || b.CrashLoop):
		// The row reads "- <status>" between KeepAlive's respawns.
		st := b.ExitStatus
		if st == 0 {
			st = 1
		}
		delete(s.m.Host.Exes, u.pid)
		u.active, u.pid, u.code, u.exit = "activating", 0, 1, st
		if b.BootsOut {
			u.enabled, u.active = false, "inactive"
		}
	case b.ExitStatus != 0:
		delete(s.m.Host.Exes, u.pid)
		u.active, u.pid, u.code, u.exit = "failed", 0, 1, b.ExitStatus
	case b.CrashLoop:
		delete(s.m.Host.Exes, u.pid)
		u.active, u.pid, u.code, u.exit = "activating", 0, 1, 1
		u.restarts++
	case b.Silent:
	case b.Connects:
		u.crashes = 0
		s.m.WriteStatus(u.pid, "connected", s.m.Clock.Now())
	default:
		u.crashes = 0
		s.m.WriteStatus(u.pid, "connecting", s.m.Clock.Now())
	}
	return nil
}

// plistProgram is a plist's ProgramArguments[0] (its first <string> in the
// library) and the version directory it is in.
func (s *Systemd) plistProgram(name string) (version, path string, err error) {
	b, err := os.ReadFile(filepath.Join(s.m.L.UnitDir(), name))
	if err != nil {
		return "", "", err
	}
	lib := s.m.L.Lib() + "/"
	_, rest, ok := strings.Cut(string(b), "<string>"+lib)
	if !ok {
		return "", "", fmt.Errorf("%s names no program in %s", name, lib)
	}
	rel, _, _ := strings.Cut(rest, "</string>")
	v, _, _ := strings.Cut(rel, "/")
	if v == "current" {
		if v, err = os.Readlink(filepath.Join(s.m.L.Lib(), "current")); err != nil {
			return "", "", err
		}
	}
	return v, lib + rel, nil
}

func (s *Systemd) Show(_ context.Context, name string) (install.UnitStatus, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.u(name)
	if err := s.ShowErr[name]; err != nil {
		return install.UnitStatus{}, err
	}
	if s.Launchd {
		if u.pid > 0 && u.respawn > 0 && s.m.Clock.Now().Sub(u.start) >= u.respawn {
			// Exited and respawned by KeepAlive: the same program, a new PID.
			exe := s.m.Host.Exes[u.pid]
			delete(s.m.Host.Exes, u.pid)
			s.nextPID++
			u.pid, u.start = 1000+s.nextPID, s.m.Clock.Now()
			s.m.Host.Exes[u.pid] = exe
			s.m.WriteStatus(u.pid, "connected", s.m.Clock.Now())
		}
		// The launchctl list row, as launchd.Show maps it.
		if !u.enabled {
			return install.UnitStatus{LoadState: "not-found", ActiveState: "inactive", UnitFileState: "disabled"}, nil
		}
		st := install.UnitStatus{LoadState: "loaded", UnitFileState: "enabled", MainPID: u.pid, ExecMainCode: 1, ExecMainStatus: u.exit}
		switch {
		case u.pid > 0:
			st.ActiveState = "active"
		case u.exit == 0:
			st.ActiveState = "inactive"
		default:
			st.ActiveState = "activating"
		}
		return st, nil
	}
	if u.active == "activating" {
		u.restarts++ // a crash loop restarts on every look, up to the start limit
		u.crashes++
		if u.crashes >= StartLimitBurst {
			u.active, u.limitHit = "failed", true
		}
	}
	st := install.UnitStatus{LoadState: "loaded", ActiveState: u.active, MainPID: u.pid, NRestarts: u.restarts,
		ExecMainCode: u.code, ExecMainStatus: u.exit, UnitFileState: "disabled"}
	if u.enabled {
		st.UnitFileState = "enabled"
	}
	return st, nil
}

// PID is a unit's MainPID.
func (s *Systemd) PID(name string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.u(name).pid
}

// Running is the version the engine unit runs ("" if none).
func (s *Systemd) Running() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, n := range []string{"lem-engine.service", "gg.lem.engine.plist"} {
		if u := s.u(n); u.active == "active" {
			return u.version
		}
	}
	return ""
}

// Verify behaves as systemd 249's systemd-analyze --user verify does to its
// runtime directory: it unlinks and rebinds runtimeDir/systemd/private (a
// unix socket, left behind, no longer listening). Given the machine's real
// XDG_RUNTIME_DIR, that cuts the user manager off, as on Ubuntu 22.04.
func (s *Systemd) Verify(_ context.Context, runtimeDir string, paths []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.call("verify")
	s.VerifyRuntimeDirs = append(s.VerifyRuntimeDirs, runtimeDir)
	// A darwin layout verifies with plutil, without a runtime directory.
	if runtimeDir != "" {
		if err := os.MkdirAll(filepath.Join(runtimeDir, "systemd"), 0o755); err != nil {
			return err
		}
		sock := filepath.Join(runtimeDir, "systemd", "private")
		_ = os.Remove(sock)
		// A socket inode (mknod, so the path may be longer than a sockaddr's).
		if err := unix.Mknod(sock, unix.S_IFSOCK|0o755, 0); err != nil {
			return err
		}
	}
	for _, p := range paths {
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		s.Verified = append(s.Verified, b)
	}
	return s.VerifyErr
}

func (s *Systemd) Linger(context.Context) (bool, error) { return s.LingerOn, nil }

func (s *Systemd) SetLinger(_ context.Context, on bool) error {
	s.call("linger %v", on)
	if s.LingerErr != nil {
		return s.LingerErr
	}
	s.LingerOn = on
	return nil
}

func (s *Systemd) RunTransient(_ context.Context, unit string, argv []string) error {
	s.call("transient %s", unit)
	s.Transient = append(s.Transient, argv)
	return nil
}

// Host is a fake /proc and /etc/os-release, and on macOS kern.proc
// (install.Ancestry, which only a darwin layout asks for).
type Host struct {
	Mounts string
	Cgroup string
	Exes   map[int]string
	OS     string
	// Parents are this process's ancestors, parent first; ParentsErr
	// fails the walk; IsDetached is a setsid re-run's process.
	Parents    []int
	ParentsErr error
	IsDetached bool
}

func (h *Host) Ancestors() ([]int, error) { return h.Parents, h.ParentsErr }
func (h *Host) Detached() bool            { return h.IsDetached }

func (h *Host) Mountinfo() ([]byte, error)  { return []byte(h.Mounts), nil }
func (h *Host) SelfCgroup() ([]byte, error) { return []byte(h.Cgroup), nil }
func (h *Host) OSRelease() ([]byte, error)  { return []byte(h.OS), nil }

func (h *Host) Exe(pid int) (string, error) {
	if p, ok := h.Exes[pid]; ok {
		if r, err := filepath.EvalSymlinks(p); err == nil {
			return r, nil
		}
		return p, nil
	}
	return "", os.ErrNotExist
}

// Runner answers tmux -V.
type Runner struct {
	TmuxVersion string // default "tmux 3.3a"
	Calls       [][]string
}

func (r *Runner) Run(_ context.Context, argv []string) ([]byte, []byte, int, error) {
	r.Calls = append(r.Calls, argv)
	if len(argv) == 2 && argv[1] == "-V" {
		return []byte(r.TmuxVersion + "\n"), nil, 0, nil
	}
	return nil, []byte("unexpected command"), 127, nil
}

// Clock is a fake clock whose Sleep returns at once.
type Clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *Clock) Sleep(_ context.Context, d time.Duration) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
	return nil
}

// Prompter answers from a script; non-interactive answers no.
type Prompter struct {
	Tty     bool
	Answers []bool   // Confirm answers, in order (then no)
	Lines   []string // Ask answers
	Asked   []string
}

func (p *Prompter) Interactive() bool { return p.Tty }

func (p *Prompter) Confirm(q string) (bool, error) {
	p.Asked = append(p.Asked, q)
	if !p.Tty || len(p.Answers) == 0 {
		return false, nil
	}
	a := p.Answers[0]
	p.Answers = p.Answers[1:]
	return a, nil
}

// ConfirmDefaultYes takes the next of Answers; with none left the person
// pressed Enter, which is yes. Non-interactive answers no.
func (p *Prompter) ConfirmDefaultYes(q string) (bool, error) {
	p.Asked = append(p.Asked, q)
	if !p.Tty {
		return false, nil
	}
	if len(p.Answers) == 0 {
		return true, nil
	}
	a := p.Answers[0]
	p.Answers = p.Answers[1:]
	return a, nil
}

func (p *Prompter) Ask(q string) (string, error) {
	p.Asked = append(p.Asked, q)
	if !p.Tty || len(p.Lines) == 0 {
		return "", nil
	}
	a := p.Lines[0]
	p.Lines = p.Lines[1:]
	return a, nil
}

// Enroller writes an enrollment.json for the origin, or refuses as an
// unattended run without both --expect flags does.
type Enroller struct {
	m         *Machine
	NeedsTerm bool
	Origins   []string
}

func (e *Enroller) Enroll(_ context.Context, cp string) error {
	e.Origins = append(e.Origins, cp)
	if e.NeedsTerm {
		return install.ErrEnrollmentNeedsConsent
	}
	e.m.Enrolled(cp, 1)
	return nil
}

// Machine is one fake host with one user.
type Machine struct {
	T      testing.TB
	Home   string
	L      install.Layout
	Env    map[string]string
	Sys    *Systemd
	Host   *Host
	Runner *Runner
	Clock  *Clock
	Prompt *Prompter
	Enroll *Enroller
	Key    *releasetest.Key
	Out    *bytes.Buffer
	Tmux   string
}

// NewMachine makes a temporary HOME with a running fake user manager, a
// tmux 3.3a on PATH and an ext4 root.
func NewMachine(t testing.TB) *Machine {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("the installer refuses root; run the tests as a user")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home", "u")
	bin := filepath.Join(root, "usr", "bin")
	for _, d := range []string{home, bin} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	tmux := filepath.Join(bin, "tmux")
	if err := os.WriteFile(tmux, []byte("#!/bin/false\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	// A short runtime directory: a unix socket path has a length limit.
	rt, err := os.MkdirTemp("", "lemrt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(rt) })
	if err := os.MkdirAll(filepath.Join(rt, "systemd"), 0o700); err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("unix", filepath.Join(rt, "systemd", "private"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	env := map[string]string{"HOME": home, "USER": "u", "PATH": bin + ":/nonexistent", "XDG_RUNTIME_DIR": rt}
	m := &Machine{
		T: t, Home: home, Env: env, L: install.LayoutFrom(env),
		Host:   &Host{Mounts: "22 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw\n", Cgroup: "0::/user.slice/user-1000.slice/session-2.scope\n", Exes: map[int]string{}, OS: "ID=debian\n"},
		Runner: &Runner{TmuxVersion: "tmux 3.3a"},
		Clock:  &Clock{now: time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)},
		Prompt: &Prompter{},
		Key:    releasetest.NewKey(),
		Out:    &bytes.Buffer{},
		Tmux:   tmux,
	}
	m.Sys = &Systemd{m: m, units: map[string]*unit{}, State: "running", Env: copyEnv(env)}
	m.Enroll = &Enroller{m: m}
	return m
}

func copyEnv(e map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range e {
		out[k] = v
	}
	return out
}

// Installer is an installer for this machine, trusting m.Key only.
func (m *Machine) Installer() *install.Installer {
	return &install.Installer{
		Layout: m.L, Env: m.Env, EUID: os.Geteuid(), Arch: "amd64", Version: "test", Self: filepath.Join(m.L.Lib(), "current", "lem"),
		Keys:    releasetest.KeySet(m.Key),
		Systemd: m.Sys, Runner: m.Runner, Host: m.Host, Prompt: m.Prompt, Clock: m.Clock, Enroll: m.Enroll, Out: m.Out,
	}
}

// Release writes a signed release directory (outside HOME) and returns it.
func (m *Machine) Release(spec releasetest.Spec) string {
	m.T.Helper()
	dir := filepath.Join(m.T.TempDir(), "release-"+spec.Version)
	if _, err := releasetest.Write(dir, m.Key, spec); err != nil {
		m.T.Fatal(err)
	}
	return dir
}

func (m *Machine) stateFile(name string, v any) {
	m.T.Helper()
	sd := m.L.StateDir()
	if err := os.MkdirAll(sd, 0o700); err != nil {
		m.T.Fatal(err)
	}
	b, _ := json.Marshal(v)
	if err := os.WriteFile(filepath.Join(sd, name), b, 0o600); err != nil {
		m.T.Fatal(err)
	}
}

// writeState is what a real engine does on start once enrolled: state.json
// at its version's schema (from that version's manifest) when absent or
// older; a newer or unreadable one is left as it is (the engine runs
// degraded, or renames a corrupt file aside, which the fake does not model).
func (m *Machine) writeState(version string) {
	sd := m.L.StateDir()
	if _, err := os.Stat(filepath.Join(sd, "enrollment.json")); err != nil {
		return
	}
	b, err := os.ReadFile(filepath.Join(m.L.Lib(), version, release.ManifestName))
	if err != nil {
		return
	}
	man, err := release.ParseManifest(b)
	if err != nil {
		return
	}
	want, ok := man.Schema("state")
	if !ok {
		return
	}
	if old, err := os.ReadFile(filepath.Join(sd, "state.json")); err == nil {
		var p struct {
			Schema *int `json:"schema"`
		}
		if json.Unmarshal(old, &p) != nil || p.Schema == nil || *p.Schema >= want {
			return
		}
	}
	m.StateSchema(want)
}

// Enrolled writes an enrollment.json naming cp with this schema.
func (m *Machine) Enrolled(cp string, schema int) {
	m.stateFile("enrollment.json", map[string]any{"schema": schema, "cp_origin": cp})
}

// StateSchema writes a state.json with this schema.
func (m *Machine) StateSchema(schema int) {
	m.stateFile("state.json", map[string]any{"schema": schema, "state_id": "s", "resources": []any{}})
}

// WriteStatus writes the engine's status.json.
func (m *Machine) WriteStatus(pid int, control string, since time.Time) {
	m.stateFile("status.json", map[string]any{"pid": pid, "control": control, "since": since.UnixMilli(), "connections": 0})
}

// Read reads a file under HOME ("" if absent).
func (m *Machine) Read(rel string) string {
	b, err := os.ReadFile(filepath.Join(m.Home, rel))
	if err != nil {
		return ""
	}
	return string(b)
}

// Snapshot lists every path under HOME with its type and content (for
// "byte-identical afterwards" checks).
func (m *Machine) Snapshot() map[string]string {
	out := map[string]string{}
	_ = filepath.Walk(m.Home, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(m.Home, p)
		switch {
		case fi.Mode()&os.ModeSymlink != 0:
			t, _ := os.Readlink(p)
			out[rel] = "-> " + t
		case fi.IsDir():
			out[rel] = "dir"
		default:
			b, _ := os.ReadFile(p)
			out[rel] = string(b)
		}
		return nil
	})
	return out
}

// Lines is the output so far, for assertions.
func (m *Machine) Lines() string { return m.Out.String() }

// Contains reports whether the calls include one with this prefix.
func (s *Systemd) Contains(prefix string) bool {
	for _, c := range s.Calls {
		if strings.HasPrefix(c, prefix) {
			return true
		}
	}
	return false
}
