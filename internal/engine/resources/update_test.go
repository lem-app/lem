// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type starts struct {
	mu   sync.Mutex
	got  []string
	fail error
}

func (s *starts) start(_ context.Context, v string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.got = append(s.got, v)
	return s.fail
}

func (s *starts) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.got)
}

func updateEnv(t *testing.T, running string) (*env, *starts) {
	e := newEnv(t)
	s := &starts{}
	e.engineVersion = func() string { return running }
	e.update = s.start
	e.restart()
	return e, s
}

func TestMachineUpdateStarts(t *testing.T) {
	parallel(t)
	e, s := updateEnv(t, "0.2.1")
	o := e.op("u1", resource.OpMachineUpdate, machine, `{"version":"0.2.2"}`)
	if o.State != resource.OpSucceeded || s.count() != 1 || s.got[0] != "0.2.2" {
		t.Fatalf("update to 0.2.2: %+v %v, starts %v", o, o.Error, s.got)
	}
	// A resend of the same document is answered, not started again.
	if o := e.op("u1", resource.OpMachineUpdate, machine, `{"version":"0.2.2"}`); o.State != resource.OpSucceeded || s.count() != 1 {
		t.Fatalf("resend: %+v, starts %v", o, s.got)
	}
	if o := e.op("u1", resource.OpMachineUpdate, machine, `{"version":"0.2.3"}`); o.State != resource.OpFailed {
		t.Fatalf("the key reused for another version: %+v", o)
	}
	// The engine already on the version: nothing to start, and no failure.
	e2, s2 := updateEnv(t, "0.2.2")
	if o := e2.op("u2", resource.OpMachineUpdate, machine, `{"version":"0.2.2"}`); o.State != resource.OpSucceeded || s2.count() != 0 {
		t.Fatalf("already 0.2.2: %+v, starts %v", o, s2.got)
	}
	// A candidate over a candidate of the same version, and the release over its candidate.
	for _, c := range [][2]string{{"0.2.2-rc.1", "0.2.2-rc.2"}, {"0.2.2-rc.2", "0.2.2"}} {
		e, s := updateEnv(t, c[0])
		if o := e.op("u3", resource.OpMachineUpdate, machine, `{"version":"`+c[1]+`"}`); o.State != resource.OpSucceeded || s.count() != 1 {
			t.Errorf("%s over %s: %+v %v", c[1], c[0], o, o.Error)
		}
	}
}

// The engine's own rule holds whatever the permit and the control plane say: each of these
// came with a valid owner's grant, and none reaches the start.
func TestMachineUpdateRefused(t *testing.T) {
	parallel(t)
	refused := func(t *testing.T, name string, o Outcome, s *starts) {
		t.Helper()
		if o.State == resource.OpSucceeded || o.Error == nil || s.count() != 0 {
			t.Errorf("%s: %+v %v, starts %v", name, o, o.Error, s.got)
		}
	}
	for _, c := range []struct{ name, running, want string }{
		{"downgrade", "0.2.2", "0.2.1"},
		{"older candidate", "0.2.2", "0.2.2-rc.3"},
		{"candidate over a stable release", "0.2.1", "0.2.2-rc.1"},
		{"candidate of another version", "0.2.1-rc.1", "0.2.2-rc.1"},
		{"development build", "", "0.2.2"},
		{"development build named dev", "dev", "0.2.2"},
	} {
		e, s := updateEnv(t, c.running)
		refused(t, c.name, e.op("r", resource.OpMachineUpdate, machine, `{"version":"`+c.want+`"}`), s)
	}
	e, s := updateEnv(t, "0.2.1")
	for i, bad := range []string{`{"version":"v0.2.2"}`, `{"version":"latest"}`, `{}`, `{"version":"0.2.2","allow_downgrade":true}`} {
		refused(t, bad, e.op("bad"+string(rune('a'+i)), resource.OpMachineUpdate, machine, bad), s)
	}
	g := e.grant(machine, protocol.ActMachineUpdate)
	g.Principal, g.Via = guest, shrA
	refused(t, "guest", e.apply(g, "g1", resource.OpMachineUpdate, machine, `{"version":"0.2.2"}`), s)
	refused(t, "terminal.create grant", e.apply(e.grant(machine, protocol.ActTerminalCreate), "g2", resource.OpMachineUpdate, machine, `{"version":"0.2.2"}`), s)
	om := e.grant(machine, protocol.ActMachineUpdate)
	om.Machine = "m_other"
	refused(t, "other machine", e.apply(om, "g3", resource.OpMachineUpdate, machine, `{"version":"0.2.2"}`), s)
	raw, req := doc(t, "g4", resource.OpMachineUpdate, machine, `{"version":"0.2.2"}`)
	refused(t, "session below version 6", e.m.applyOperation(context.Background(), e.grant(machine, protocol.ActMachineUpdate), raw, req, wire.VersionRestart, nil), s)
	// The control: the same request from the owner starts.
	if o := e.op("g5", resource.OpMachineUpdate, machine, `{"version":"0.2.2"}`); o.State != resource.OpSucceeded || s.count() != 1 {
		t.Fatalf("the owner's update: %+v %v", o, o.Error)
	}
	// No start configured: refused.
	e3 := newEnv(t)
	if o := e3.op("n1", resource.OpMachineUpdate, machine, `{"version":"0.2.2"}`); o.State != resource.OpFailed || o.Error.Code != resource.ErrUnsupported {
		t.Fatalf("no updater: %+v", o)
	}
}

// Whatever asks, the engine starts its installer once at a time and no sooner than a minute after
// the last start.
func TestMachineUpdateIsPaced(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	var mu sync.Mutex
	now := time.Unix(1_800_000_000, 0)
	e.wall = func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	s := &starts{}
	release := make(chan struct{})
	entered := make(chan struct{}, 4)
	e.engineVersion = func() string { return "0.2.1" }
	e.update = func(ctx context.Context, v string) error {
		entered <- struct{}{}
		<-release
		return s.start(ctx, v)
	}
	e.restart()
	done := make(chan Outcome, 1)
	go func() { done <- e.op("p1", resource.OpMachineUpdate, machine, `{"version":"0.2.2"}`) }()
	<-entered
	if o := e.op("p2", resource.OpMachineUpdate, machine, `{"version":"0.2.3"}`); o.State != resource.OpFailed || o.Error.Code != resource.ErrBusy || !o.Error.Retryable {
		t.Fatalf("a second update while one starts: %+v", o)
	}
	close(release)
	if o := <-done; o.State != resource.OpSucceeded || s.count() != 1 {
		t.Fatalf("the first: %+v", o)
	}
	mu.Lock()
	now = now.Add(59 * time.Second)
	mu.Unlock()
	if o := e.op("p3", resource.OpMachineUpdate, machine, `{"version":"0.2.3"}`); o.State != resource.OpFailed || o.Error.Code != resource.ErrBusy || s.count() != 1 {
		t.Fatalf("another update within the minute: %+v, starts %v", o, s.got)
	}
	mu.Lock()
	now = now.Add(time.Second)
	mu.Unlock()
	go func() { <-entered }()
	if o := e.op("p4", resource.OpMachineUpdate, machine, `{"version":"0.2.3"}`); o.State != resource.OpSucceeded || s.count() != 2 {
		t.Fatalf("an update a minute later: %+v, starts %v", o, s.got)
	}
}
