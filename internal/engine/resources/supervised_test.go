//go:build linux

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// supervised gives the env's manager the engine's own supervisor for its holder: start is
// what the service manager does when it is asked for one.
func supervised(t *testing.T, e *env, start func() (string, int)) {
	t.Helper()
	// The service manager is looked for at its socket before it is asked.
	rt, err := os.MkdirTemp("", "lrt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(rt) })
	if err := os.Mkdir(filepath.Join(rt, "systemd"), 0o700); err != nil {
		t.Fatal(err)
	}
	um, err := net.Listen("unix", filepath.Join(rt, "systemd", "private"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = um.Close() })
	t.Setenv("XDG_RUNTIME_DIR", rt)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	sup := ptyholder.NewSupervisor(ptyholder.SupervisorConfig{
		Starter: &ptyholder.Starter{Self: self, Args: []string{"pty-holder"}, Socket: e.hold.sock, Wait: 10 * time.Second,
			Run: func(context.Context, []string) ([]byte, int, error) {
				out, code := start()
				return []byte(out), code, nil
			}},
		Poll: 50 * time.Millisecond, MinBackoff: 50 * time.Millisecond, MaxBackoff: 100 * time.Millisecond,
	})
	e.holder = sup
	e.restart()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); e.m.Run(ctx) }()
	ran := make(chan struct{})
	go func() { defer close(ran); sup.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-ran; <-done })
}

// On a machine with no holder the engine has one started, and terminals are made in it. When
// that holder is gone its terminals are said to be lost as soon as the next one answers, and
// not at the reconciler's next round, which here is an hour away.
func TestTerminalsInTheHolderTheEngineHasStarted(t *testing.T) {
	e := newEnv(t)
	e.hold.stop()
	starts := make(chan struct{}, 16)
	supervised(t, e, func() (string, int) {
		// Said before the holder answers: a terminal can be made in it from then on.
		starts <- struct{}{}
		e.hold.start()
		return "", 0
	})
	id := e.createTerminal("made")
	if len(starts) == 0 {
		t.Fatal("no holder was asked for")
	}
	s, _ := e.attach(id)
	c := collect(s)
	_, _ = s.Write([]byte("echo in-$((6*7))\r"))
	if !eventually(10*time.Second, func() bool { return c.has("in-42") }) {
		t.Fatalf("the shell never answered: %q", c.text())
	}
	e.hold.stop()
	if !eventually(20*time.Second, func() bool {
		r := e.row(id)
		return r != nil && r.Terminal != nil && r.Terminal.Status.State == resource.TermLost
	}) {
		t.Fatalf("the terminal of a holder that is gone: %+v", e.row(id))
	}
	e.createTerminal("after")
}

// A create that no holder can be had for fails with a reason the person can act on, in bounded
// time, and none of what went wrong on the machine is in it.
func TestCreateSaysWhenNoHolderCanBeStarted(t *testing.T) {
	e := newEnv(t)
	e.hold.stop()
	supervised(t, e, func() (string, int) { return "no such unit /home/someone", 1 })
	began := time.Now()
	o := e.op("k", resource.OpTerminalCreate, machine, `{"label":"x","cols":80,"rows":24}`)
	if o.Error == nil || o.Error.Code != resource.ErrUnavailable || o.Error.Message != "terminal service did not start; lem status on the machine says why" {
		t.Fatalf("create: %+v %v", o, o.Error)
	}
	if d := time.Since(began); d > 15*time.Second {
		t.Errorf("the create was held for %v", d)
	}
	if r := o.Reply(); r.Error == nil || strings.Contains(r.Error.Message, "someone") {
		t.Errorf("the result: %+v", r.Error)
	}
}
