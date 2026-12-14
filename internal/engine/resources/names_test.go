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

package resources

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
)

func termArgs(label string) string { return fmt.Sprintf(`{"label":%q,"cols":80,"rows":24}`, label) }
func appArgs(label string, port int) string {
	return fmt.Sprintf(`{"label":%q,"port":%d}`, label, port)
}

// wantTaken fails unless o is a final name_taken with message msg.
func wantTaken(t *testing.T, o Outcome, msg string) {
	t.Helper()
	if o.State != resource.OpFailed || o.Error == nil || o.Error.Code != resource.ErrNameTaken || o.Error.Retryable || o.Error.Message != msg {
		t.Fatalf("want name_taken %q, got %+v %+v", msg, o, o.Error)
	}
	if w := o.Error.Wire(); w.Code != "name_taken" || w.Message != msg {
		t.Fatalf("wire error %+v", w)
	}
}

func countKind(e *env, kind resource.Kind) int {
	n := 0
	for _, r := range e.m.cfg.Store.Snapshot().Resources {
		if r.Ref.Kind == kind {
			n++
		}
	}
	return n
}

// A second terminal of the same name is refused, in any case and with any
// surrounding white space, and makes no row and no tmux session.
func TestNameTakenTerminal(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.createTerminal("shell")
	for _, c := range []struct{ label, shown string }{
		{"shell", "shell"}, {"Shell", "Shell"}, {"SHELL", "SHELL"}, {" shell", "shell"}, {"shell  ", "shell"},
		{" sHeLl　", "sHeLl"}, {"ſhell", "ſhell"}, // U+017F folds to s
	} {
		o := e.op(randomID(), resource.OpTerminalCreate, machine, termArgs(c.label))
		wantTaken(t, o, "This machine already has a terminal named "+c.shown+".")
	}
	if n := countKind(e, resource.KindTerminal); n != 1 {
		t.Fatalf("%d terminal rows", n)
	}
	if n := len(sessions(t, e)); n != 1 {
		t.Fatalf("%d sessions", n)
	}
	// Names that only look alike are other names.
	for _, label := range []string{"shell 2", "shel", "shell-"} {
		e.createTerminal(label)
	}
}

// A blank label is no name: both creates refuse it as invalid_argument,
// before anything runs. A blank row stored before the rule still loads.
func TestBlankLabelRefused(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	for _, label := range []string{" ", "   ", " ", "　 "} {
		for _, c := range []struct {
			kind resource.OpKind
			args string
		}{{resource.OpTerminalCreate, termArgs(label)}, {resource.OpAppCreate, appArgs(label, web.port)}} {
			o := e.op(randomID(), c.kind, machine, c.args)
			if o.State != resource.OpFailed || o.Error == nil || o.Error.Code != resource.ErrInvalidArgument || o.Error.Message != "label must not be blank" {
				t.Fatalf("%s %q: %+v %+v", c.kind, label, o, o.Error)
			}
		}
	}
	if n := len(e.m.cfg.Store.Snapshot().Resources); n != 0 {
		t.Fatalf("%d rows", n)
	}
	id := e.createTerminal("shell")
	if err := e.m.update(func(st *state.State) error { st.Resources[st.Find(id)].Label = " "; return nil }); err != nil {
		t.Fatal(err)
	}
	e.restart()
	if r := e.row(id); r == nil || r.Label != " " {
		t.Fatalf("the blank row after a restart: %+v", r)
	}
}

// A second app of the same name is refused; an app and a terminal may
// share one.
func TestNameTakenApp(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	if o := e.op(randomID(), resource.OpAppCreate, machine, appArgs("web", web.port)); o.State != resource.OpSucceeded {
		t.Fatalf("app.create: %+v", o)
	}
	wantTaken(t, e.op(randomID(), resource.OpAppCreate, machine, appArgs("Web ", web.port)), "This machine already has an app named Web.")
	if n := countKind(e, resource.KindApp); n != 1 {
		t.Fatalf("%d app rows", n)
	}
	e.createTerminal("web")
	if o := e.op(randomID(), resource.OpAppCreate, machine, appArgs("shell", web.port)); o.State != resource.OpSucceeded {
		t.Fatalf("app.create: %+v", o)
	}
	e.createTerminal("Shell")
}

// A resend of a create (same key, same bytes) gets the answer it got the
// first time: the success, never name_taken against itself; and a refused
// create's resend is the same refusal.
func TestNameTakenIdempotency(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	o1 := e.op("K", resource.OpTerminalCreate, machine, termArgs("shell"))
	o2 := e.op("K", resource.OpTerminalCreate, machine, termArgs("shell"))
	if o1.State != resource.OpSucceeded || o2.State != resource.OpSucceeded || o2.OpID != o1.OpID || *o2.Target != *o1.Target {
		t.Fatalf("resend: %+v %+v", o1, o2)
	}
	a1 := e.op("A", resource.OpAppCreate, machine, appArgs("web", web.port))
	a2 := e.op("A", resource.OpAppCreate, machine, appArgs("web", web.port))
	if a1.State != resource.OpSucceeded || a2.State != resource.OpSucceeded || a2.OpID != a1.OpID {
		t.Fatalf("app resend: %+v %+v", a1, a2)
	}
	r1 := e.op("L", resource.OpTerminalCreate, machine, termArgs("shell"))
	r2 := e.op("L", resource.OpTerminalCreate, machine, termArgs("shell"))
	wantTaken(t, r1, "This machine already has a terminal named shell.")
	if r2.OpID != r1.OpID {
		t.Fatalf("refusal resend: %+v %+v", r1, r2)
	}
	wantTaken(t, r2, "This machine already has a terminal named shell.")
	if n := len(sessions(t, e)); n != 1 {
		t.Fatalf("%d sessions", n)
	}
}

// A stopped terminal holds its name until its row is pruned; a deleted
// app frees its name at once.
func TestNameHeldUntilGone(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	id := e.createTerminal("shell")
	if o := e.op(randomID(), resource.OpTerminalStop, trm(id), `{}`); o.State != resource.OpSucceeded {
		t.Fatalf("stop: %+v", o)
	}
	wantTaken(t, e.op(randomID(), resource.OpTerminalCreate, machine, termArgs("shell")), "This machine already has a terminal named shell.")
	if err := e.m.update(func(st *state.State) error { prune(st, time.Now().Add(resource.Retention+time.Hour)); return nil }); err != nil {
		t.Fatal(err)
	}
	if e.row(id) != nil {
		t.Fatal("not pruned")
	}
	e.createTerminal("shell")

	a := e.op(randomID(), resource.OpAppCreate, machine, appArgs("web", web.port))
	if a.State != resource.OpSucceeded {
		t.Fatalf("app.create: %+v", a)
	}
	if d := e.op(randomID(), resource.OpAppDelete, *a.Target, `{}`); d.State != resource.OpSucceeded {
		t.Fatalf("app.delete: %+v", d)
	}
	if o := e.op(randomID(), resource.OpAppCreate, machine, appArgs("web", web.port)); o.State != resource.OpSucceeded {
		t.Fatalf("app.create after delete: %+v", o)
	}
}

// An app.create that is still running holds its name, although its row
// is only added when it finishes; if it fails, the name is free again.
func TestRunningAppCreateHoldsName(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	e.m.hooks.running = func(k resource.OpKind) {
		if k == resource.OpAppCreate {
			once.Do(func() { close(entered); <-release })
		}
	}
	var first Outcome
	done := make(chan struct{})
	go func() {
		defer close(done)
		first = e.op(randomID(), resource.OpAppCreate, machine, appArgs("web", web.port))
	}()
	<-entered
	wantTaken(t, e.op(randomID(), resource.OpAppCreate, machine, appArgs("WEB", web.port)), "This machine already has an app named WEB.")
	close(release)
	<-done
	if first.State != resource.OpSucceeded {
		t.Fatalf("first: %+v", first)
	}

	// A create that fails while it runs (here the listener check, with no
	// tcp tables to read) frees its name.
	procRoot := e.m.cfg.ProcRoot
	e.m.cfg.ProcRoot = t.TempDir()
	o := e.op(randomID(), resource.OpAppCreate, machine, appArgs("api", web.port))
	e.m.cfg.ProcRoot = procRoot
	if o.State != resource.OpFailed || o.Error.Code != resource.ErrInternal {
		t.Fatalf("app.create without tcp tables: %+v %+v", o, o.Error)
	}
	if op := findByKey(e.m.cfg.Store.Snapshot(), resource.PrincipalString(owner), o.Key); op == nil || op.Refused {
		t.Fatalf("the failure was a refusal, not a run: %+v", op)
	}
	if o := e.op(randomID(), resource.OpAppCreate, machine, appArgs("api", web.port)); o.State != resource.OpSucceeded {
		t.Fatalf("app.create after a failed one: %+v %+v", o, o.Error)
	}
}

// Simultaneous creates of one name: exactly one succeeds, for terminals
// and for apps (whose row is written only when the create finishes).
func TestConcurrentCreatesOneWins(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	for _, c := range []struct {
		kind resource.OpKind
		args string
	}{
		{resource.OpTerminalCreate, termArgs("shell")},
		{resource.OpAppCreate, appArgs("web", web.port)},
	} {
		const n = 12
		outs := make([]Outcome, n)
		start := make(chan struct{})
		var wg sync.WaitGroup
		for i := range n {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				outs[i] = e.op(randomID(), c.kind, machine, c.args)
			}()
		}
		close(start)
		wg.Wait()
		won := 0
		for _, o := range outs {
			switch {
			case o.State == resource.OpSucceeded:
				won++
			case o.Error != nil && o.Error.Code == resource.ErrNameTaken:
			default:
				t.Fatalf("%s: %+v %+v", c.kind, o, o.Error)
			}
		}
		if won != 1 {
			t.Fatalf("%s: %d creates of one name succeeded", c.kind, won)
		}
	}
	if a, b := countKind(e, resource.KindTerminal), countKind(e, resource.KindApp); a != 1 || b != 1 {
		t.Fatalf("%d terminal and %d app rows", a, b)
	}
}

// freeName takes the lowest free number against the names of the kind.
func TestFreeName(t *testing.T) {
	t.Parallel()
	st := state.Fresh()
	add := func(kind resource.Kind, label string) {
		st.Resources = append(st.Resources, state.Resource{Meta: resource.Meta{Ref: resource.Ref{Kind: kind, ID: label}, Label: label}})
	}
	if got := freeName(st, resource.KindTerminal, "recovered"); got != "recovered" {
		t.Fatalf("empty: %q", got)
	}
	add(resource.KindTerminal, "Recovered")
	add(resource.KindTerminal, "recovered 3")
	add(resource.KindApp, "recovered 2")
	if got := freeName(st, resource.KindTerminal, "recovered"); got != "recovered 2" {
		t.Fatalf("got %q", got)
	}
	add(resource.KindTerminal, "recovered 2")
	if got := freeName(st, resource.KindTerminal, "recovered"); got != "recovered 4" {
		t.Fatalf("got %q", got)
	}
}

// Rows that shared a name before the rule load, are served and operate as
// before; their name stays held.
func TestExistingDuplicatesKeepWorking(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	a, b := e.createTerminal("shell"), e.createTerminal("other")
	if err := e.m.update(func(st *state.State) error {
		st.Resources[st.Find(b)].Label = "Shell"
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	e.restart()
	snap, ok := e.m.Snapshot()
	if !ok || len(snap.Resources) != 2 || snap.Resources[0].Label != "shell" || snap.Resources[1].Label != "Shell" {
		t.Fatalf("snapshot: %+v", snap)
	}
	s, _ := e.attach(b)
	_ = s.Close()
	for _, id := range []string{a, b} {
		if o := e.op(randomID(), resource.OpTerminalStop, trm(id), `{}`); o.State != resource.OpSucceeded {
			t.Fatalf("stop %s: %+v", id, o)
		}
	}
	wantTaken(t, e.op(randomID(), resource.OpTerminalCreate, machine, termArgs("shell")), "This machine already has a terminal named shell.")
}
