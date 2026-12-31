// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
)

func (e *env) createService(args string) Outcome {
	e.t.Helper()
	return e.op(randomID(), resource.OpServiceCreate, machine, args)
}

func (e *env) renameService(id, name string) Outcome {
	e.t.Helper()
	return e.op(randomID(), resource.OpServiceRename, svc(id), renameArgs(name))
}

func TestServiceLifecycle(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newWebApp(t)
	o := e.createService(appArgs("db", web.port))
	succeeded(t, "service.create", o)
	id := o.Target.ID
	r := e.row(id)
	if r == nil || r.Ref != svc(id) || r.App != nil || r.Service == nil || r.Service.Pin != (resource.ListenerPin{UID: e.m.cfg.EngineUID}) ||
		r.Service.Spec.Upstream.Addr != netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), uint16(web.port)) {
		t.Fatalf("the row: %+v", r)
	}
	if _, err := e.m.openApp(context.Background(), e.lease(svc(id), protocol.ActAppOpen), svc(id), netip.Addr{}); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("a service opened as an app: %v", err)
	}
	if o := e.op(randomID(), resource.OpAppDelete, svc(id), `{}`); o.State != resource.OpFailed || e.row(id) == nil {
		t.Errorf("a service deleted as an app: %+v", o)
	}

	wantRenamed(t, e, e.renameService(id, "db-2"), id, "db-2")
	e.restart()
	if r := e.row(id); r == nil || r.Label != "db-2" || r.Service == nil {
		t.Fatalf("after a restart: %+v", r)
	}
	succeeded(t, "service.delete", e.op(randomID(), resource.OpServiceDelete, svc(id), `{}`))
	if e.row(id) != nil {
		t.Error("the row is still there")
	}
	if s := stateSchema(t, e.dir); s != "1" {
		t.Errorf("with no service left the schema is %s", s)
	}
}

func TestAServiceIsALoopbackPortWithANameToType(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	o := e.createService(`{"label":"db","port":80}`)
	succeeded(t, "service.create", o)
	refused := func(what string, o Outcome) {
		t.Helper()
		if o.Error == nil || o.Error.Code != resource.ErrInvalidArgument {
			t.Errorf("%s: %+v %v", what, o, o.Error)
		}
	}
	for _, args := range []string{`"port":0`, `"port":65536`, `"port":80,"addr":"10.0.0.1"`, `"port":80,"addr":"localhost"`, `"port":80,"addr":"::ffff:127.0.0.1"`,
		`"port":80,"addr":"127.0.0.2"`, `"port":80,"addr":"0.0.0.0"`, `"port":80,"addr":"169.254.169.254"`, `"port":80,"host":"devbox"`} {
		refused(args, e.createService(`{"label":"x",`+args+`}`))
	}
	for _, name := range []string{"", "DB", "my db", "-db", "db/x", "db.x", "é", "db\n", "a2345678901234567890123456789012"} {
		refused(fmt.Sprintf("the name %q", name), e.createService(appArgs(name, 80)))
		refused(fmt.Sprintf("renamed to %q", name), e.renameService(o.Target.ID, name))
	}
	wantRenamed(t, e, e.renameService(o.Target.ID, "a234567890123456789012345678901"), o.Target.ID, "a234567890123456789012345678901")
	if n := len(e.m.cfg.Store.Snapshot().Resources); n != 1 {
		t.Errorf("%d services", n)
	}
}

func TestServiceOfAnotherUser(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newWebApp(t)
	e.m.cfg.ProcRoot = fakeProcRoot(t, fmt.Sprintf("127.0.0.1:%d", web.port), 4242)
	args := func(approved string) string { return fmt.Sprintf(`{"label":"ssh","port":%d%s}`, web.port, approved) }
	for _, approved := range []string{"", `,"listener_uid":4243`} {
		o := e.createService(args(approved))
		if o.Error == nil || o.Error.Code != resource.ErrForeignListener || o.Error.Listener == nil || o.Error.Listener.UID != 4242 {
			t.Errorf("with %q: %+v %v", approved, o, o.Error)
		}
	}
	o := e.createService(args(`,"listener_uid":4242`))
	succeeded(t, "approved", o)
	if pin := e.row(o.Target.ID).Service.Pin; pin != (resource.ListenerPin{UID: 4242}) {
		t.Errorf("held to %+v", pin)
	}
}

func TestAServicesNameIsOneOnItsMachine(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newWebApp(t)
	entered, release := make(chan struct{}), make(chan struct{})
	e.m.hooks.running = func(k resource.OpKind) {
		if k == resource.OpServiceCreate {
			close(entered)
			<-release
		}
	}
	made := make(chan Outcome)
	go func() { made <- e.createService(appArgs("db", web.port)) }()
	<-entered
	const taken = "This machine already has a service named db."
	wantTaken(t, e.createService(appArgs("db", web.port)), taken)
	succeeded(t, "an app of that name", e.op(randomID(), resource.OpAppCreate, machine, appArgs("db", web.port)))
	close(release)
	db := <-made
	succeeded(t, "service.create", db)
	e.m.hooks.running = nil

	wantTaken(t, e.createService(appArgs("db", web.port)), taken)
	other := e.createService(appArgs("cache", web.port))
	succeeded(t, "the same port under another name", other)
	wantTaken(t, e.renameService(other.Target.ID, "db"), taken)
	succeeded(t, "service.delete", e.op(randomID(), resource.OpServiceDelete, *db.Target, `{}`))
	wantRenamed(t, e, e.renameService(other.Target.ID, "db"), other.Target.ID, "db")
}

// The engine stopped while it made one: the row says whether it was made.
func TestAnInterruptedServiceCreateIsSettled(t *testing.T) {
	parallel(t)
	e := newAccessEnv(t)
	now := time.Now().UTC()
	ops := map[string]resource.Operation{}
	for key, id := range map[string]string{"made": svcOne, "not made": "svc_01ARZ3NDEKTSV4RRFFQ69G5FA9"} {
		ops[key] = resource.Operation{ID: resource.NewID(resource.PrefixOperation, now), Key: key, Principal: resource.PrincipalString(owner),
			Kind: resource.OpServiceCreate, Target: svc(id), State: resource.OpRunning, CreatedAt: now}
	}
	if err := e.m.update(func(st *state.State) error {
		st.Operations = append(st.Operations, ops["made"], ops["not made"])
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	e.restart()
	st := e.m.cfg.Store.Snapshot()
	if op := st.FindOp(ops["made"].ID); op.State != resource.OpSucceeded {
		t.Errorf("made: %+v", op)
	}
	if op := st.FindOp(ops["not made"].ID); op.State != resource.OpFailed || op.Error == nil || op.Error.Code != resource.ErrInterrupted {
		t.Errorf("not made: %+v", op)
	}
}

// A row this engine cannot read is not served, and the owner can still be rid of it.
func TestAServiceThatCannotBeReadIsDeleted(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	if err := e.m.update(func(st *state.State) error {
		st.Quarantined = append(st.Quarantined, fmt.Appendf(nil, `{"ref":{"kind":"service","id":%q},"label":"Not One To Type"}`, svcOne))
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if o := e.renameService(svcOne, "db"); o.Error == nil || o.Error.Code != resource.ErrNotFound {
		t.Errorf("renamed: %+v", o)
	}
	succeeded(t, "service.delete", e.op(randomID(), resource.OpServiceDelete, svc(svcOne), `{}`))
	if n := len(e.m.cfg.Store.Snapshot().Quarantined); n != 0 {
		t.Errorf("%d rows kept", n)
	}
}

func TestAServiceDeleteThatCannotBeWrittenIsNotDone(t *testing.T) {
	parallel(t)
	e := newAccessEnv(t)
	succeeded(t, "link.grant", e.giveTo(svcOne, mgrA, pin("m_laptop", "Ed25519")))
	full := filepath.Join(e.dir, state.FileName+".tmp")
	if err := os.Mkdir(full, 0o700); err != nil {
		t.Fatal(err)
	}
	remove := func() Outcome { return e.op(randomID(), resource.OpServiceDelete, svc(svcOne), `{}`) }
	if o := remove(); o.State != resource.OpFailed || o.Error == nil || o.Error.Code != resource.ErrInternal {
		t.Errorf("while the disk is full: %+v %v", o, o.Error)
	}
	if _, held := e.m.MachineGrant(mgrA, "m_laptop"); !held || e.row(svcOne) == nil {
		t.Errorf("after a delete that failed, its access is held: %t, its row: %+v", held, e.row(svcOne))
	}
	if err := os.Remove(full); err != nil {
		t.Fatal(err)
	}
	succeeded(t, "once it is not", remove())
}

func TestRenamesAndAServiceDeleteAreJournalled(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newWebApp(t)
	db := e.createService(appArgs("db", web.port))
	succeeded(t, "service.create", db)
	for _, c := range []struct {
		kind   resource.OpKind
		target resource.Ref
		args   string
	}{
		{resource.OpAppRename, app(e.createApp(web.port)), renameArgs("grafana")},
		{resource.OpServiceRename, *db.Target, renameArgs("db-2")},
		{resource.OpServiceDelete, *db.Target, `{}`},
	} {
		o := e.op(randomID(), c.kind, c.target, c.args)
		succeeded(t, string(c.kind), o)
		j, err := os.ReadFile(filepath.Join(e.dir, state.JournalName))
		if err != nil {
			t.Fatal(err)
		}
		var got []state.Entry
		for line := range bytes.Lines(j) {
			var entry state.Entry
			if err := json.Unmarshal(line, &entry); err != nil {
				t.Fatal(err)
			}
			if entry.OpID == o.OpID {
				entry.Time = time.Time{}
				got = append(got, entry)
			}
		}
		if want := []state.Entry{{Event: "operation", Principal: resource.PrincipalString(owner), Resource: c.target.ID, Action: string(c.kind),
			Outcome: string(resource.OpSucceeded), OpID: o.OpID, Args: json.RawMessage(c.args)}}; !reflect.DeepEqual(got, want) {
			t.Errorf("%s in the journal: %+v, want %+v", c.kind, got, want)
		}
	}
}
