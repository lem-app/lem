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

package install

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

// lcResult is one canned answer of a command.
type lcResult struct {
	out, errOut string
	code        int
}

// lcRunner answers launchctl, id and plutil from scripts: each command
// line (argv joined by spaces) has a queue of answers; the last one
// repeats. Anything unscripted is exit 127.
type lcRunner struct {
	answers map[string][]lcResult
	calls   []string
}

func (r *lcRunner) on(cmd string, res ...lcResult) { r.answers[cmd] = append(r.answers[cmd], res...) }

func (r *lcRunner) Run(_ context.Context, argv []string) ([]byte, []byte, int, error) {
	cmd := strings.Join(argv, " ")
	r.calls = append(r.calls, cmd)
	q := r.answers[cmd]
	if len(q) == 0 {
		return nil, []byte("unscripted"), 127, nil
	}
	res := q[0]
	if len(q) > 1 {
		r.answers[cmd] = q[1:]
	}
	return []byte(res.out), []byte(res.errOut), res.code, nil
}

// lcClock is a fake clock: Sleep advances it.
type lcClock struct{ now time.Time }

func (c *lcClock) Now() time.Time { return c.now }
func (c *lcClock) Sleep(_ context.Context, d time.Duration) error {
	c.now = c.now.Add(d)
	return nil
}

const (
	lc        = "/bin/launchctl"
	engineTgt = "gui/501/gg.lem.engine"
	tmuxTgt   = "gui/501/gg.lem.tmux"
	unitDir   = "/Users/u/Library/LaunchAgents"
)

func newLC() (*launchd, *lcRunner, *lcClock) {
	r := &lcRunner{answers: map[string][]lcResult{}}
	c := &lcClock{now: time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)}
	return NewLaunchd(r, 501, unitDir, c).(*launchd), r, c
}

func ran(r *lcRunner, cmd string) int {
	n := 0
	for _, c := range r.calls {
		if c == cmd {
			n++
		}
	}
	return n
}

func TestLaunchdIsSystemRunning(t *testing.T) {
	ctx := context.Background()
	l, r, _ := newLC()
	r.on(lc+" print gui/501", lcResult{out: "gui/501 = {\n...", code: 0})
	if st, err := l.IsSystemRunning(ctx); err != nil || st != "running" {
		t.Fatalf("logged in: %q %v", st, err)
	}
	// ADR-0008 §4.2: 125 for a user with no GUI login; the output is never read.
	l, r, _ = newLC()
	r.on(lc+" print gui/501", lcResult{errOut: "Could not print domain: 125: Domain does not support specified action", code: 125})
	if st, err := l.IsSystemRunning(ctx); err != nil || st == "running" {
		t.Fatalf("no GUI login: %q %v", st, err)
	}
}

func TestLaunchdEnvironment(t *testing.T) {
	ctx := context.Background()
	l, r, _ := newLC()
	r.on("/usr/bin/id -P 501", lcResult{out: "u:********:501:20::0:0:U:/Users/u:/bin/zsh\n"})
	r.on(lc+" getenv XDG_STATE_HOME", lcResult{out: "/Users/u/st\n"})
	// Unset variables: launchctl getenv prints nothing (any exit status).
	for _, k := range []string{"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "PATH"} {
		r.on(lc+" getenv "+k, lcResult{code: 0})
	}
	r.on(lc+" getenv XDG_CACHE_HOME", lcResult{code: 1})
	env, err := l.Environment(ctx)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"HOME": "/Users/u", "XDG_STATE_HOME": "/Users/u/st", "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}
	if len(env) != len(want) {
		t.Fatalf("%v", env)
	}
	for k, v := range want {
		if env[k] != v {
			t.Fatalf("%s=%q in %v", k, env[k], env)
		}
	}
	// The account's line must be this uid's, ten fields, an absolute home.
	for _, bad := range []string{
		"u:*:502:20::0:0:U:/Users/u:/bin/zsh\n",      // another uid
		"u:*:501:20:U:/Users/u:/bin/zsh\n",           // the 7-field passwd form
		"u:*:501:20::0:0:U:relative:/bin/zsh\n",      // a relative home
		"u:*:501:20::0:0:U:/Users/u:/bin/zsh\nx:y\n", // two lines
		"",
	} {
		l, r, _ := newLC()
		r.on("/usr/bin/id -P 501", lcResult{out: bad})
		if _, err := l.Environment(ctx); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

// ADR-0008 §6.1: EnableNow bootstraps only a job that is not loaded. On a
// loaded gg.lem.tmux it does nothing: a second bootstrap fails (exit 5),
// and a restart would end every terminal.
func TestLaunchdEnableNow(t *testing.T) {
	ctx := context.Background()
	l, r, _ := newLC()
	r.on(lc+" print "+tmuxTgt, lcResult{code: 113})
	r.on(lc+" bootstrap gui/501 "+unitDir+"/gg.lem.tmux.plist", lcResult{code: 0})
	if err := l.EnableNow(ctx, "gg.lem.tmux.plist"); err != nil {
		t.Fatal(err)
	}
	if ran(r, lc+" bootstrap gui/501 "+unitDir+"/gg.lem.tmux.plist") != 1 {
		t.Fatalf("not bootstrapped: %v", r.calls)
	}

	l, r, _ = newLC()
	r.on(lc+" print "+tmuxTgt, lcResult{code: 0})
	if err := l.EnableNow(ctx, "gg.lem.tmux.plist"); err != nil {
		t.Fatal(err)
	}
	for _, c := range r.calls {
		if !strings.HasPrefix(c, lc+" print ") {
			t.Fatalf("EnableNow on a loaded tmux job ran %q", c)
		}
	}

	// Any other exit status of print fails closed: nothing is bootstrapped.
	l, r, _ = newLC()
	r.on(lc+" print "+tmuxTgt, lcResult{code: 1, errOut: "huh"})
	if err := l.EnableNow(ctx, "gg.lem.tmux.plist"); err == nil || ran(r, lc+" bootstrap gui/501 "+unitDir+"/gg.lem.tmux.plist") != 0 {
		t.Fatalf("print exit 1: %v %v", err, r.calls)
	}
	// A bootstrap that fails is an error that says why.
	l, r, _ = newLC()
	r.on(lc+" print "+tmuxTgt, lcResult{code: 113})
	r.on(lc+" bootstrap gui/501 "+unitDir+"/gg.lem.tmux.plist", lcResult{code: 5, errOut: "Bootstrap failed: 5: Input/output error"})
	if err := l.EnableNow(ctx, "gg.lem.tmux.plist"); err == nil || !strings.Contains(err.Error(), "exit 5") {
		t.Fatalf("bootstrap 5: %v", err)
	}
}

// ADR-0008 §6.1, §14.2 (d): bootout is asynchronous, so Stop polls print
// until it exits 113, and Restart bootstraps only after that. Without the
// poll the bootstrap would come while the job is still loaded (exit 5).
func TestLaunchdStopWaitsForTheJobToGo(t *testing.T) {
	ctx := context.Background()
	l, r, c := newLC()
	start := c.now
	r.on(lc+" bootout "+engineTgt, lcResult{code: 0})
	r.on(lc+" print "+engineTgt, lcResult{code: 0}, lcResult{code: 0}, lcResult{code: 0}, lcResult{code: 113})
	r.on(lc+" bootstrap gui/501 "+unitDir+"/gg.lem.engine.plist", lcResult{code: 0})
	if err := l.Restart(ctx, "gg.lem.engine.plist"); err != nil {
		t.Fatal(err)
	}
	want := []string{lc + " bootout " + engineTgt, lc + " print " + engineTgt, lc + " print " + engineTgt, lc + " print " + engineTgt,
		lc + " print " + engineTgt, lc + " bootstrap gui/501 " + unitDir + "/gg.lem.engine.plist"}
	if !slices.Equal(r.calls, want) {
		t.Fatalf("calls\n%s\nwant\n%s", strings.Join(r.calls, "\n"), strings.Join(want, "\n"))
	}
	if c.now.Sub(start) != 3*stopPoll {
		t.Fatalf("waited %s", c.now.Sub(start))
	}

	// Not loaded: bootout exits 3, and that is done.
	l, r, _ = newLC()
	r.on(lc+" bootout "+engineTgt, lcResult{code: 3, errOut: "Boot-out failed: 3: No such process"})
	if err := l.Stop(ctx, "gg.lem.engine.plist"); err != nil || len(r.calls) != 1 {
		t.Fatalf("not loaded: %v %v", err, r.calls)
	}

	// A job that never goes: an error after the bound, not a hang.
	l, r, c = newLC()
	start = c.now
	r.on(lc+" bootout "+engineTgt, lcResult{code: 0})
	r.on(lc+" print "+engineTgt, lcResult{code: 0})
	if err := l.Stop(ctx, "gg.lem.engine.plist"); err == nil || !strings.Contains(err.Error(), "still loaded") {
		t.Fatalf("never gone: %v", err)
	}
	if c.now.Sub(start) < stopTimeout {
		t.Fatalf("gave up after %s", c.now.Sub(start))
	}

	// bootout failing otherwise, and print failing during the poll, fail.
	l, r, _ = newLC()
	r.on(lc+" bootout "+engineTgt, lcResult{code: 1})
	if err := l.DisableNow(ctx, "gg.lem.engine.plist"); err == nil {
		t.Fatal("bootout exit 1 accepted")
	}
	l, r, _ = newLC()
	r.on(lc+" bootout "+engineTgt, lcResult{code: 0})
	r.on(lc+" print "+engineTgt, lcResult{code: 0}, lcResult{code: 64})
	if err := l.Stop(ctx, "gg.lem.engine.plist"); err == nil {
		t.Fatal("print exit 64 during the poll accepted")
	}
}

func TestLaunchdStart(t *testing.T) {
	ctx := context.Background()
	l, r, _ := newLC()
	r.on(lc+" print "+engineTgt, lcResult{code: 0})
	r.on(lc+" kickstart "+engineTgt, lcResult{code: 0})
	if err := l.Start(ctx, "gg.lem.engine.plist"); err != nil || ran(r, lc+" kickstart "+engineTgt) != 1 {
		t.Fatalf("loaded: %v %v", err, r.calls)
	}
	l, r, _ = newLC()
	r.on(lc+" print "+engineTgt, lcResult{code: 113})
	r.on(lc+" bootstrap gui/501 "+unitDir+"/gg.lem.engine.plist", lcResult{code: 0})
	if err := l.Start(ctx, "gg.lem.engine.plist"); err != nil || ran(r, lc+" bootstrap gui/501 "+unitDir+"/gg.lem.engine.plist") != 1 {
		t.Fatalf("not loaded: %v %v", err, r.calls)
	}
}

// Only the two Lem labels, from their plist names.
func TestLaunchdLabels(t *testing.T) {
	l, r, _ := newLC()
	for _, u := range []string{"lem-engine.service", "gg.lem.engine", "gg.lem.engine.plist/../x.plist", "com.apple.x.plist", "gg.lem.Engine.plist", "gg.lem.a b.plist"} {
		if err := l.EnableNow(context.Background(), u); err == nil {
			t.Errorf("%q accepted", u)
		}
	}
	if len(r.calls) != 0 {
		t.Fatalf("ran %v", r.calls)
	}
}

const listOut = "PID\tStatus\tLabel\n" +
	"13000\t0\tgg.lem.tmux\n" +
	"-\t0\tcom.apple.something\n" +
	"-\t3\tgg.lem.engine\n" +
	"412\t-9\tcom.apple.other\n"

// ADR-0008 §6.1, §14.2 (n): the table form of launchctl list, read
// narrowly; a changed format fails closed.
func TestParseLaunchctlList(t *testing.T) {
	for _, c := range []struct {
		out, label       string
		active           string
		pid, code, state int
		loaded           bool
	}{
		{listOut, "gg.lem.tmux", "active", 13000, 1, 0, true},
		{listOut, "gg.lem.engine", "activating", 0, 1, 3, true}, // exit 3: respawned after ThrottleInterval
		{strings.Replace(listOut, "-\t3\tgg.lem.engine", "-\t0\tgg.lem.engine", 1), "gg.lem.engine", "inactive", 0, 1, 0, true},
		{strings.Replace(listOut, "-\t3\tgg.lem.engine", "-\t-9\tgg.lem.engine", 1), "gg.lem.engine", "activating", 0, 2, 9, true},
		{"PID\tStatus\tLabel\n", "gg.lem.engine", "inactive", 0, 0, 0, false},
	} {
		st, err := parseLaunchctlList([]byte(c.out), c.label)
		if err != nil {
			t.Fatalf("%s: %v", c.label, err)
		}
		if st.ActiveState != c.active || st.MainPID != c.pid || st.ExecMainCode != c.code || st.ExecMainStatus != c.state ||
			(st.LoadState == "loaded") != c.loaded || (st.UnitFileState == "enabled") != c.loaded || st.NRestarts != 0 {
			t.Errorf("%s in %q: %+v", c.label, c.out, st)
		}
	}
	for _, bad := range []string{
		"",
		"PID Status Label\n13000 0 gg.lem.tmux\n",                      // spaces, not tabs
		"Label\tPID\tStatus\n",                                         // another header
		"PID\tStatus\tLabel\nabc\t0\tgg.lem.tmux\n",                    // a non-numeric PID
		"PID\tStatus\tLabel\n0\t0\tgg.lem.tmux\n",                      // PID 0
		"PID\tStatus\tLabel\n12\tx\tgg.lem.tmux\n",                     // a non-numeric status
		"PID\tStatus\tLabel\n12\t0\tgg.lem.tmux\textra\n",              // four columns
		"PID\tStatus\tLabel\n12\t0\tgg.lem.tmux\n13\t0\tgg.lem.tmux\n", // twice
		"PID\tStatus\tLabel\n-\t0\tcom.apple.x\nnonsense\n",            // any bad row, even another job's
	} {
		if _, err := parseLaunchctlList([]byte(bad), "gg.lem.tmux"); !errors.Is(err, errListFormat) {
			t.Errorf("%q: %v", bad, err)
		}
	}
	l, r, _ := newLC()
	r.on(lc+" list", lcResult{out: listOut})
	if st, err := l.Show(context.Background(), "gg.lem.tmux.plist"); err != nil || st.MainPID != 13000 {
		t.Fatalf("Show: %+v %v", st, err)
	}
	l, r, _ = newLC()
	r.on(lc+" list", lcResult{code: 1})
	if _, err := l.Show(context.Background(), "gg.lem.tmux.plist"); err == nil {
		t.Fatal("list exit 1 accepted")
	}
}

func TestLaunchdRest(t *testing.T) {
	ctx := context.Background()
	l, r, _ := newLC()
	r.on("/usr/bin/plutil -lint /a.plist /b.plist", lcResult{out: "/a.plist: OK\n/b.plist: OK\n"})
	if err := l.Verify(ctx, "", []string{"/a.plist", "/b.plist"}); err != nil {
		t.Fatal(err)
	}
	l, r, _ = newLC()
	r.on("/usr/bin/plutil -lint /a.plist", lcResult{code: 1, errOut: "/a.plist: Encountered unknown tag"})
	if err := l.Verify(ctx, "", []string{"/a.plist"}); err == nil {
		t.Fatal("plutil exit 1 accepted")
	}
	if on, err := l.Linger(ctx); on || err != nil {
		t.Fatal("linger on macOS")
	}
	if err := l.SetLinger(ctx, true); !errors.Is(err, ErrNotOnMacOS) {
		t.Fatalf("SetLinger: %v", err)
	}
	if err := l.RunTransient(ctx, "x", []string{"/bin/true"}); !errors.Is(err, errNoTransient) {
		t.Fatalf("RunTransient: %v", err)
	}
	if l.DaemonReload(ctx) != nil || l.ResetFailed(ctx, "gg.lem.engine.plist") != nil {
		t.Fatal("no-ops failed")
	}
	if len(r.calls) != 1 {
		t.Fatalf("ran %v", r.calls)
	}
}

// N4 (review macos-phase2-1): a bootstrap refused because the job is
// turned off for this user (Login Items) says so; print-disabled is read
// only then, and an unknown answer adds nothing.
func TestLaunchdBootstrapSaysDisabled(t *testing.T) {
	ctx := context.Background()
	boot := lc + " bootstrap gui/501 " + unitDir + "/gg.lem.engine.plist"
	for name, c := range map[string]struct {
		disabled lcResult
		want     bool
	}{
		"disabled (macOS 13+)": {lcResult{out: "disabled services = {\n\t\"com.apple.x\" => enabled\n\t\"gg.lem.engine\" => disabled\n}\n"}, true},
		"true (before 13)":     {lcResult{out: "disabled services = {\n\t\"gg.lem.engine\" => true\n}\n"}, true},
		"enabled":              {lcResult{out: "disabled services = {\n\t\"gg.lem.engine\" => enabled\n\t\"gg.lem.tmux\" => disabled\n}\n"}, false},
		"not listed":           {lcResult{out: "disabled services = {\n}\n"}, false},
		"print-disabled fails": {lcResult{code: 1}, false},
	} {
		t.Run(name, func(t *testing.T) {
			l, r, _ := newLC()
			r.on(lc+" print "+engineTgt, lcResult{code: lcNoService})
			r.on(boot, lcResult{code: 119, errOut: "Bootstrap failed: 119: Service is disabled"})
			r.on(lc+" print-disabled gui/501", c.disabled)
			err := l.EnableNow(ctx, "gg.lem.engine.plist")
			if err == nil {
				t.Fatal("a refused bootstrap passed")
			}
			if got := strings.Contains(err.Error(), "Login Items"); got != c.want {
				t.Fatalf("Login Items hint %v, want %v: %v", got, c.want, err)
			}
		})
	}
	// A bootstrap that succeeds never reads print-disabled.
	l, r, _ := newLC()
	r.on(lc+" print "+engineTgt, lcResult{code: lcNoService})
	r.on(boot, lcResult{})
	if err := l.EnableNow(ctx, "gg.lem.engine.plist"); err != nil || ran(r, lc+" print-disabled gui/501") != 0 {
		t.Fatalf("%v %v", err, r.calls)
	}
}
