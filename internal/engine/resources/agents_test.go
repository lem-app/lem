// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// The resource side asks for a typing permit by itself, the owner's or a guest's, whatever the
// streams' router let through, and ends a reading with the connection it came over.
func TestAgentIsOpenedForThoseWhoType(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.cfg.AgentView = func() bool { return true }
	id := e.createTerminal("one")
	watcher := protocol.Principal{Issuer: owner.Issuer, Subject: "u_watcher", Tenant: owner.Tenant}
	if e.grantShare(shrA, id, watcher.Subject, protocol.RoleTerminalViewer, time.Hour, "Wim").State != resource.OpSucceeded ||
		e.grantShare(shrB, id, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	for name, l := range map[string]*fakeLease{
		"a guest who watches":     e.guestLease(watcher, shrA, trm(id), protocol.ActTerminalView),
		"one asking to type":      e.guestLease(watcher, shrA, trm(id), protocol.ActTerminalAttach),
		"by another's share":      e.guestLease(watcher, shrB, trm(id), protocol.ActTerminalAttach),
		"a typing guest's view":   e.guestLease(guest, shrB, trm(id), protocol.ActTerminalView),
		"a guest by no share":     e.guestLease(guest, "", trm(id), protocol.ActTerminalAttach),
		"the owner by a share":    e.guestLease(owner, shrB, trm(id), protocol.ActTerminalAttach),
		"the owner's view permit": e.lease(trm(id), protocol.ActTerminalView),
		"another terminal's":      e.lease(trm(resource.NewID(resource.PrefixTerminal, time.Now())), protocol.ActTerminalAttach),
	} {
		if sub, err := e.m.openAgent(l, trm(id), "", 0); sub != nil || resource.CodeOf(err) != resource.ErrNotFound {
			t.Errorf("%s: %v", name, err)
		}
	}
	for name, l := range map[string]*fakeLease{
		"the owner":            e.lease(trm(id), protocol.ActTerminalAttach),
		"a guest who may type": e.guestLease(guest, shrB, trm(id), protocol.ActTerminalAttach),
	} {
		sub, err := e.m.openAgent(l, trm(id), "", 0)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		l.end()
		select {
		case <-sub.Done():
		case <-time.After(10 * time.Second):
			t.Fatalf("%s: the reading outlived its connection", name)
		}
	}
}

// Planted: a guest's share is taken back with the stream still open and nobody told yet. The
// next action is refused.
func TestAgentGuestActionNeedsTheShare(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.cfg.AgentView = func() bool { return true }
	id := e.createTerminal("one")
	if o := e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace"); o.State != resource.OpSucceeded {
		t.Fatal(o.Error)
	}
	p, err := e.m.openAgent(e.guestLease(guest, shrA, trm(id), protocol.ActTerminalAttach), trm(id), "", 0)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	if err := p.Do([]byte("no action")); err != agent.ErrAction {
		t.Fatalf("before: %v", err)
	}
	if err := e.m.RevokeShares([]string{shrA}, e.now()); err != nil {
		t.Fatal(err)
	}
	if err := p.Do([]byte("no action")); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("after: %v", err)
	}
}

// Planted: the permit or the switch goes away with the stream still open and nobody told yet.
// The next action is refused, and by who asks and not by what it says.
func TestAgentActionIsAskedForEachTime(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	on := true
	e.m.cfg.AgentView = func() bool { return on }
	id := e.createTerminal("one")
	const none = "no action"
	for name, stop := range map[string]func(l *fakeLease) (undo func()){
		"the permit ended": func(l *fakeLease) func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			l.live = false
			return func() {}
		},
		"the permit is a guest's by now": func(l *fakeLease) func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			l.g.Principal = guest
			return func() {}
		},
		"switched off": func(*fakeLease) func() { on = false; return func() { on = true } },
	} {
		l := e.lease(trm(id), protocol.ActTerminalAttach)
		p, err := e.m.openAgent(l, trm(id), "", 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := p.Do([]byte(none)); err != agent.ErrAction {
			t.Fatalf("%s: before: %v", name, err)
		}
		undo := stop(l)
		if err := p.Do([]byte(none)); err == agent.ErrAction || resource.CodeOf(err) != resource.ErrNotFound {
			t.Errorf("%s: %v", name, err)
		}
		undo()
		p.Close()
	}
}

type whoseIs struct {
	provider.TerminalProvider
	id  string
	err error
}

func (w whoseIs) Whose(context.Context, int) (string, error) { return w.id, w.err }

// The holder may keep a terminal this engine does not have, and may be unable to say.
func TestTerminalOfAnAgent(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("one")
	was := e.m.terminals
	defer func() { e.m.terminals = was }()
	stuck := errors.New("stuck")
	for name, c := range map[string]struct {
		w    whoseIs
		want error
	}{
		"its own":           {whoseIs{id: id}, nil},
		"one it has not":    {whoseIs{id: resource.NewID(resource.PrefixTerminal, time.Now())}, agent.ErrNoTerminal},
		"in none":           {whoseIs{err: &ptyholder.Error{Code: ptyholder.CodeNotFound}}, agent.ErrNoTerminal},
		"an older holder":   {whoseIs{err: &ptyholder.Error{Code: ptyholder.CodeUnsupported}}, agent.ErrNoTerminal},
		"one not answering": {whoseIs{err: stuck}, stuck},
	} {
		c.w.TerminalProvider = was
		e.m.terminals = c.w
		got, err := e.m.terminalOf(context.Background(), 1)
		if !errors.Is(err, c.want) || err == nil && got != id {
			t.Errorf("%s: %q, %v", name, got, err)
		}
	}
}
