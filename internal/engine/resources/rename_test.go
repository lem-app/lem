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
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func renameArgs(label string) string { return fmt.Sprintf(`{"label":%q}`, label) }

// rename runs terminal.rename (or app.rename for an app ref) under a new key.
func (e *env) rename(ref resource.Ref, label string) Outcome {
	e.t.Helper()
	kind := resource.OpTerminalRename
	if ref.Kind == resource.KindApp {
		kind = resource.OpAppRename
	}
	return e.op(randomID(), kind, ref, renameArgs(label))
}

func wantRenamed(t *testing.T, e *env, o Outcome, id, label string) {
	t.Helper()
	if o.State != resource.OpSucceeded || o.Error != nil || o.Target == nil || o.Target.ID != id {
		t.Fatalf("rename to %q: %+v %+v", label, o, o.Error)
	}
	if r := e.row(id); r == nil || r.Label != label {
		t.Fatalf("row after the rename to %q: %+v", label, r)
	}
}

// A rename changes the label and updated_at and nothing else: the tmux
// session, its local facts, the creation time and the state stay; the
// inventory reports the new name under a new seq, and the rename is
// journalled.
func TestRenameTerminal(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("shell")
	before := *e.row(id)
	seq := e.m.cfg.Store.Snapshot().InventorySeq

	o := e.rename(trm(id), "build logs")
	wantRenamed(t, e, o, id, "build logs")
	after := *e.row(id)
	if after.UpdatedAt.Before(before.UpdatedAt) {
		t.Fatalf("updated_at went back: %v then %v", before.UpdatedAt, after.UpdatedAt)
	}
	after.Label, after.UpdatedAt = before.Label, before.UpdatedAt
	if after.CreatedAt != before.CreatedAt || after.Recovered != before.Recovered ||
		*after.Terminal != *before.Terminal {
		t.Fatalf("a rename changed more than the label:\n%+v\n%+v", before, after)
	}
	if got := sessions(t, e); len(got) != 1 || got[0] != "lem-"+id {
		t.Fatalf("tmux sessions after the rename: %v", got)
	}
	snap, ok := e.m.Snapshot()
	if !ok || snap.Seq <= seq || len(snap.Resources) != 1 || snap.Resources[0].Label != "build logs" {
		t.Fatalf("inventory after the rename: %+v (seq was %d)", snap, seq)
	}
	op := findByKey(e.m.cfg.Store.Snapshot(), resource.PrincipalString(owner), o.Key)
	if op == nil || op.Kind != resource.OpTerminalRename || op.State != resource.OpSucceeded || op.Refused || op.FinishedAt == nil {
		t.Fatalf("the recorded operation: %+v", op)
	}
}

// Its own name is free for it: the same label, a change of case, outer
// spaces. The exact same label changes nothing, not even updated_at.
func TestRenameOwnName(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("shell")
	e.createTerminal("other")
	at := e.row(id).UpdatedAt
	seq := e.m.cfg.Store.Snapshot().InventorySeq
	wantRenamed(t, e, e.rename(trm(id), "shell"), id, "shell")
	if e.row(id).UpdatedAt != at || e.m.cfg.Store.Snapshot().InventorySeq != seq {
		t.Fatal("a rename to the same label changed the row")
	}
	wantRenamed(t, e, e.rename(trm(id), "Shell"), id, "Shell")
	wantRenamed(t, e, e.rename(trm(id), " SHELL "), id, " SHELL ")
	wantRenamed(t, e, e.rename(trm(id), "shell"), id, "shell")
}

// Another terminal's name is name_taken, in any case and spacing, and
// changes nothing; a resend of the refused key is the same refusal. An
// app's name is free for a terminal, and a terminal's for an app.
func TestRenameNameTaken(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	a, b := e.createTerminal("shell"), e.createTerminal("other")
	for _, label := range []string{"shell", "SHELL", " Shell  ", "ſhell"} {
		o := e.rename(trm(b), label)
		wantTaken(t, o, "This machine already has a terminal named "+strings.TrimSpace(label)+".")
	}
	if e.row(b).Label != "other" || e.row(a).Label != "shell" {
		t.Fatalf("labels after refusals: %q %q", e.row(a).Label, e.row(b).Label)
	}
	r1 := e.op("K", resource.OpTerminalRename, trm(b), renameArgs("shell"))
	r2 := e.op("K", resource.OpTerminalRename, trm(b), renameArgs("shell"))
	wantTaken(t, r1, "This machine already has a terminal named shell.")
	if r2.OpID != r1.OpID {
		t.Fatalf("a resend of a refused rename: %+v %+v", r1, r2)
	}
	wantTaken(t, r2, "This machine already has a terminal named shell.")

	ao := e.op(randomID(), resource.OpAppCreate, machine, appArgs("web", web.port))
	if ao.State != resource.OpSucceeded {
		t.Fatalf("app.create: %+v", ao)
	}
	wantRenamed(t, e, e.rename(trm(b), "web"), b, "web")
	wantRenamed(t, e, e.rename(*ao.Target, "shell"), ao.Target.ID, "shell")
	ao2 := e.op(randomID(), resource.OpAppCreate, machine, appArgs("api", web.port))
	if ao2.State != resource.OpSucceeded {
		t.Fatalf("app.create: %+v", ao2)
	}
	wantTaken(t, e.rename(*ao2.Target, "Shell"), "This machine already has an app named Shell.")
	// The freed name is free.
	wantRenamed(t, e, e.rename(trm(a), "other"), a, "other")
}

// The same key with the same bytes returns the recorded success; with
// other args it is idempotency_mismatch, and the label stays.
func TestRenameIdempotency(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("shell")
	o1 := e.op("K", resource.OpTerminalRename, trm(id), renameArgs("one"))
	wantRenamed(t, e, o1, id, "one")
	wantRenamed(t, e, e.rename(trm(id), "two"), id, "two")
	o2 := e.op("K", resource.OpTerminalRename, trm(id), renameArgs("one"))
	if o2.State != resource.OpSucceeded || o2.OpID != o1.OpID {
		t.Fatalf("resend: %+v %+v", o1, o2)
	}
	if e.row(id).Label != "two" {
		t.Fatalf("a resend renamed again: %q", e.row(id).Label)
	}
	o3 := e.op("K", resource.OpTerminalRename, trm(id), renameArgs("three"))
	if o3.State != resource.OpFailed || o3.Error.Code != resource.ErrIdempotencyMismatch || e.row(id).Label != "two" {
		t.Fatalf("same key, other label: %+v %+v %q", o3, o3.Error, e.row(id).Label)
	}
}

// A blank or malformed label is invalid_argument before anything runs.
func TestRenameInvalidLabel(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("shell")
	for _, c := range []struct{ args, msg string }{
		{renameArgs(" "), "label must not be blank"},
		{renameArgs("　"), "label must not be blank"},
		{renameArgs(""), "invalid arguments"},
		{renameArgs("a#b"), "invalid arguments"},
		{renameArgs("a‮b"), "invalid arguments"},
		{renameArgs(strings.Repeat("x", 65)), "invalid arguments"},
		{`{}`, "invalid arguments"},
		{`{"label":"x","cols":80}`, "invalid arguments"},
	} {
		o := e.op(randomID(), resource.OpTerminalRename, trm(id), c.args)
		if o.State != resource.OpFailed || o.Error == nil || o.Error.Code != resource.ErrInvalidArgument || o.Error.Message != c.msg {
			t.Fatalf("%s: %+v %+v", c.args, o, o.Error)
		}
	}
	if e.row(id).Label != "shell" {
		t.Fatalf("label %q", e.row(id).Label)
	}
}

// A stopped, exited or recovered terminal still holds a name and can be
// renamed; renamed, its old name is free. A quarantined row, an unknown
// ID and a ref of the other kind are not_found.
func TestRenameStates(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("shell")
	if o := e.op(randomID(), resource.OpTerminalStop, trm(id), `{}`); o.State != resource.OpSucceeded {
		t.Fatalf("stop: %+v", o)
	}
	wantRenamed(t, e, e.rename(trm(id), "old shell"), id, "old shell")
	if e.row(id).Terminal.Status.State != resource.TermStopped {
		t.Fatalf("a rename restarted it: %+v", e.row(id).Terminal.Status)
	}
	e.createTerminal("shell")

	rec := e.createTerminal("recovered")
	if err := e.m.update(func(st *state.State) error {
		r := &st.Resources[st.Find(rec)]
		r.Recovered, r.Terminal.Status.State = true, resource.TermExited
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	wantRenamed(t, e, e.rename(trm(rec), "found"), rec, "found")
	if !e.row(rec).Recovered {
		t.Fatal("a rename dropped recovered")
	}

	q := resource.NewID(resource.PrefixTerminal, time.Now())
	if err := e.m.update(func(st *state.State) error {
		st.Quarantined = append(st.Quarantined, []byte(`{"ref":{"kind":"terminal","id":"`+q+`"},"label":"bad"}`))
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	for _, ref := range []resource.Ref{trm(q), trm(resource.NewID(resource.PrefixTerminal, time.Now()))} {
		if o := e.rename(ref, "x"); o.State != resource.OpFailed || o.Error.Code != resource.ErrNotFound {
			t.Fatalf("rename %s: %+v %+v", ref.ID, o, o.Error)
		}
	}
	// app.rename on a terminal's ID: not_found.
	if o := e.op(randomID(), resource.OpAppRename, app(id), renameArgs("x")); o.State != resource.OpFailed || o.Error.Code != resource.ErrNotFound {
		t.Fatalf("app.rename of a terminal: %+v %+v", o, o.Error)
	}
}

// An app's rename leaves its route alone: the same upstream, reachability
// and origin, and a stream opened before it still serves.
func TestRenameApp(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	o := e.op(randomID(), resource.OpAppCreate, machine, appArgs("web", web.port))
	if o.State != resource.OpSucceeded {
		t.Fatalf("app.create: %+v", o)
	}
	before := *e.row(o.Target.ID)
	wantRenamed(t, e, e.rename(*o.Target, "grafana"), o.Target.ID, "grafana")
	after := *e.row(o.Target.ID)
	if after.App.Spec != before.App.Spec || after.App.Pin != before.App.Pin || after.CreatedAt != before.CreatedAt {
		t.Fatalf("a rename changed the route:\n%+v\n%+v", before.App, after.App)
	}
	// A running app.create holds its name against a rename too.
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	e.m.hooks.running = func(k resource.OpKind) {
		if k == resource.OpAppCreate {
			once.Do(func() { close(entered); <-release })
		}
	}
	done := make(chan Outcome)
	go func() { done <- e.op(randomID(), resource.OpAppCreate, machine, appArgs("api", web.port)) }()
	<-entered
	wantTaken(t, e.rename(*o.Target, "API"), "This machine already has an app named API.")
	close(release)
	if c := <-done; c.State != resource.OpSucceeded {
		t.Fatalf("app.create: %+v", c)
	}
}

// A terminal attached while it is renamed stays attached: the stream
// carries bytes both ways after the rename, and the tmux client is the
// same one.
func TestRenameKeepsStream(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("shell")
	s, _ := e.attach(id)
	defer s.Close()
	out := collect(s)
	waitClients(t, e, id, 1, 3*time.Second)
	wantRenamed(t, e, e.rename(trm(id), "renamed"), id, "renamed")
	if _, err := s.Write([]byte("echo AFTER_$((40+2))_RENAME\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(3*time.Second, func() bool { return out.has("AFTER_42_RENAME") }) {
		t.Fatal("no output through the stream after the rename")
	}
	select {
	case <-out.eof:
		t.Fatal("the rename closed the stream")
	default:
	}
	if clients(e, id) != 1 || e.m.Attached(id) != 1 {
		t.Fatalf("clients %d, attached %d", clients(e, id), e.m.Attached(id))
	}
}

// Creates and renames of one name at once, terminals and apps alike:
// exactly one gets it (run under -race).
func TestConcurrentRenameAndCreate(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	const n = 6
	var terms []string
	for i := range n {
		terms = append(terms, e.createTerminal(fmt.Sprintf("t%d", i)))
	}
	var apps []resource.Ref
	for i := range n {
		o := e.op(randomID(), resource.OpAppCreate, machine, appArgs(fmt.Sprintf("a%d", i), web.port))
		if o.State != resource.OpSucceeded {
			t.Fatalf("app.create: %+v", o)
		}
		apps = append(apps, *o.Target)
	}
	for _, c := range []struct {
		create resource.OpKind
		args   string
		refs   []resource.Ref
	}{
		{resource.OpTerminalCreate, termArgs("Wanted"), func() []resource.Ref {
			var r []resource.Ref
			for _, id := range terms {
				r = append(r, trm(id))
			}
			return r
		}()},
		{resource.OpAppCreate, appArgs("Wanted", web.port), apps},
	} {
		outs := make([]Outcome, 2*n)
		start := make(chan struct{})
		var wg sync.WaitGroup
		for i := range 2 * n {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				if i < n {
					outs[i] = e.rename(c.refs[i], "wanted")
				} else {
					outs[i] = e.op(randomID(), c.create, machine, c.args)
				}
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
				t.Fatalf("%s: %+v %+v", c.create, o, o.Error)
			}
		}
		if won != 1 {
			t.Fatalf("%s: %d of the creates and renames to one name succeeded", c.create, won)
		}
		holders := 0
		for _, r := range e.m.cfg.Store.Snapshot().Resources {
			if r.Ref.Kind == c.refs[0].Kind && sameName(r.Label, "wanted") {
				holders++
			}
		}
		if holders != 1 {
			t.Fatalf("%s: %d rows hold the name", c.create, holders)
		}
	}
}

// a rename needs a grant for exactly that action on exactly that
// resource. A grant for terminal.stop (or attach, or app.rename) on the
// terminal, or for terminal.rename on another terminal, is not_found, and
// renames nothing.
func TestRenameNeedsItsOwnGrant(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id, other := e.createTerminal("shell"), e.createTerminal("other")
	for _, g := range []protocol.Grant{
		e.grant(trm(id), protocol.ActTerminalStop),
		e.grant(trm(id), protocol.ActTerminalAttach),
		e.grant(trm(id), protocol.ActAppRename),
		e.grant(trm(other), protocol.ActTerminalRename),
		e.grant(machine, protocol.ActTerminalCreate),
	} {
		o := e.apply(g, randomID(), resource.OpTerminalRename, trm(id), renameArgs("x"))
		if o.State != resource.OpFailed || o.Error.Code != resource.ErrNotFound {
			t.Fatalf("rename under a grant for %v on %v: %+v", g.Scopes[0].Actions, g.Scopes[0].Resource, o)
		}
	}
	g := e.grant(trm(id), protocol.ActTerminalRename)
	g.Principal.Subject = "someone-else"
	if o := e.apply(g, randomID(), resource.OpTerminalRename, trm(id), renameArgs("x")); o.State != resource.OpFailed || o.Error.Code != resource.ErrNotFound {
		t.Fatalf("rename for another principal: %+v", o)
	}
	if e.row(id).Label != "shell" {
		t.Fatalf("renamed to %q", e.row(id).Label)
	}
}

// through the verifier, an operation permit binds the document's
// kind, target and bytes. A rename document under a permit for
// terminal.stop is refused, as is a stop document under a rename permit,
// and a rename permit's hash does not cover another label (app.rename
// cannot name a terminal at all: the permit grammar refuses it, vector
// op-app-rename-on-terminal). A stopped
// terminal can be renamed through it (VerifierConfig.Named); without
// Named, item 8 refuses it as a stop would be.
func TestRenameThroughTheVerifier(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	ve := newVerifier(t, e)
	id := e.createTerminal("shell")
	req := func(kind, args string) []byte {
		return []byte(fmt.Sprintf(`{"key":"K","kind":%q,"target":{"kind":"terminal","id":%q},"args":%s}`, kind, id, args))
	}
	rename := req("terminal.rename", renameArgs("build"))
	stop := req("terminal.stop", `{}`)
	for _, c := range []struct {
		name    string
		act     protocol.Action
		permit  []byte // the request the permit was made for
		request []byte // what arrives
	}{
		{"a rename under a stop permit for its bytes", protocol.ActTerminalStop, rename, rename},
		{"a stop under a rename permit for its bytes", protocol.ActTerminalRename, stop, stop},
		{"a rename under a stop permit", protocol.ActTerminalStop, stop, rename},
		{"a rename of another label", protocol.ActTerminalRename, rename, req("terminal.rename", renameArgs("evil"))},
	} {
		p := ve.permit(t, randomID(), "K", c.act, id, c.permit, 0)
		if _, err := ve.v.VerifyOperationRequest(p, c.request); err == nil {
			t.Fatalf("%s was accepted", c.name)
		}
	}
	if e.row(id).Label != "shell" {
		t.Fatalf("renamed to %q", e.row(id).Label)
	}

	if o := e.op(randomID(), resource.OpTerminalStop, trm(id), `{}`); o.State != resource.OpSucceeded {
		t.Fatalf("stop: %+v", o)
	}
	p := ve.permit(t, randomID(), "K", protocol.ActTerminalRename, id, rename, 0)
	vop, err := ve.v.VerifyOperationRequest(p, rename)
	if err != nil {
		t.Fatalf("a stopped terminal's rename: %v", err)
	}
	wantRenamed(t, e, e.m.ApplyOperation(context.Background(), vop, wire.MaxVersion, nil), id, "build")

	strict := newVerifierWithKey(t, e, ve) // no Named
	again := req("terminal.rename", renameArgs("again"))
	if _, err := strict.v.VerifyOperationRequest(ve.permit(t, randomID(), "K", protocol.ActTerminalRename, id, again, 0), again); err == nil {
		t.Fatal("without Named, a stopped terminal's rename passed item 8")
	}
}

// An app.create still running holds its name (m.creating): a rename of
// another app to that name, recased, is name_taken while it runs, and the
// create then gets the name. A terminal may take it: names are per kind.
func TestRenameWhileAppCreateRuns(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	other := e.op(randomID(), resource.OpAppCreate, machine, appArgs("other", web.port))
	if other.State != resource.OpSucceeded {
		t.Fatalf("app.create: %+v", other)
	}
	term := e.createTerminal("shell")
	entered, release := make(chan struct{}), make(chan struct{})
	e.m.hooks.running = func(k resource.OpKind) {
		if k == resource.OpAppCreate {
			close(entered)
			<-release
		}
	}
	var created Outcome
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		created = e.op(randomID(), resource.OpAppCreate, machine, appArgs("Wanted", web.port))
	}()
	<-entered
	if o := e.rename(*other.Target, "wanted"); o.State != resource.OpFailed || o.Error == nil || o.Error.Code != resource.ErrNameTaken {
		t.Fatalf("a rename to a running create's name: %+v %+v", o, o.Error)
	}
	wantRenamed(t, e, e.rename(trm(term), "wanted"), term, "wanted")
	close(release)
	wg.Wait()
	e.m.hooks.running = nil
	if created.State != resource.OpSucceeded || e.row(created.Target.ID).Label != "Wanted" || e.row(other.Target.ID).Label != "other" {
		t.Fatalf("the create after the refused rename: %+v %+v", created, created.Error)
	}
}

// A rename of a resource another operation is running on is busy, naming
// that operation, and changes nothing; once it has finished the rename
// goes through.
func TestRenameWhileBusy(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	term := e.createTerminal("shell")
	a := e.op(randomID(), resource.OpAppCreate, machine, appArgs("web", web.port))
	if a.State != resource.OpSucceeded {
		t.Fatalf("app.create: %+v", a)
	}
	for _, c := range []struct {
		ref  resource.Ref
		kind resource.OpKind
	}{
		{trm(term), resource.OpTerminalStop},
		{*a.Target, resource.OpAppDelete},
	} {
		entered, release := make(chan struct{}), make(chan struct{})
		e.m.hooks.running = func(k resource.OpKind) {
			if k == c.kind {
				close(entered)
				<-release
			}
		}
		var first Outcome
		var wg sync.WaitGroup
		wg.Add(1)
		go func() { defer wg.Done(); first = e.op(randomID(), c.kind, c.ref, `{}`) }()
		<-entered
		before := e.row(c.ref.ID).Label
		o := e.rename(c.ref, "renamed")
		if o.Error == nil || o.Error.Code != resource.ErrBusy || o.Error.ActiveOp == "" {
			t.Fatalf("a rename during %s: %+v %+v", c.kind, o, o.Error)
		}
		if r := e.row(c.ref.ID); r == nil || r.Label != before {
			t.Fatalf("a busy rename changed the row: %+v", r)
		}
		close(release)
		wg.Wait()
		e.m.hooks.running = nil
		if first.State != resource.OpSucceeded || o.Error.ActiveOp != first.OpID {
			t.Fatalf("%s: %+v; busy named %q", c.kind, first, o.Error.ActiveOp)
		}
	}
	// The stopped terminal can be renamed now.
	wantRenamed(t, e, e.rename(trm(term), "renamed"), term, "renamed")
}
