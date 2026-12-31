// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime/pprof"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const laptop = "m_laptop"

func ofMachine(id string) protocol.Principal { p := owner; p.Machine = id; return p }

// newServedEnv is a machine whose svcOne is a program that answers what it is told, with laptop's access mgrA to it.
func newServedEnv(t *testing.T) *env {
	t.Helper()
	e := newAccessEnv(t)
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); _, _ = io.Copy(c, c) }()
		}
	}()
	e.serviceIs(svcOne, l.Addr().(*net.TCPAddr).AddrPort(), uint32(os.Getuid()))
	succeeded(t, "link.grant", e.giveTo(svcOne, mgrA, pin(laptop, "Ed25519")))
	return e
}

func (e *env) serviceIs(id string, at netip.AddrPort, uid uint32) {
	e.t.Helper()
	if err := e.m.update(func(st *state.State) error {
		s := st.Resources[st.Find(id)].Service
		s.Spec.Upstream.Addr, s.Pin = at, resource.ListenerPin{UID: uid}
		return nil
	}); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) laptops() *fakeLease {
	return e.guestLease(ofMachine(laptop), mgrA, svc(svcOne), protocol.ActServiceConnect)
}

func (e *env) connects(l lease, id string) (*ServiceStream, error) {
	return e.m.openService(e.t.Context(), l, svc(id))
}

func (e *env) connected(l lease) *ServiceStream {
	e.t.Helper()
	s, err := e.connects(l, svcOne)
	if err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(func() { _ = s.Close() })
	return s
}

func answers(s *ServiceStream) bool {
	b := make([]byte, 2)
	_, err := s.Write([]byte("hi"))
	_, rerr := io.ReadFull(s, b)
	return err == nil && rerr == nil && string(b) == "hi"
}

func closes(t *testing.T, what string, s *ServiceStream) {
	t.Helper()
	select {
	case <-s.Done():
	case <-time.After(5 * time.Second):
		t.Fatalf("%s: the stream goes on", what)
	}
	if _, err := s.Read(make([]byte, 1)); err == nil || err == io.EOF {
		t.Errorf("%s: a read of it: %v", what, err)
	}
}

func TestAServiceIsForTheMachineItsAccessNames(t *testing.T) {
	parallel(t)
	e := newServedEnv(t)
	if !answers(e.connected(e.laptops())) {
		t.Fatal("no answer from the service")
	}
	connect := protocol.ActServiceConnect
	someoneElse := ofMachine(laptop)
	someoneElse.Subject = "u_other"
	for name, l := range map[string]*fakeLease{
		"another machine":                     e.guestLease(ofMachine("m_other"), mgrA, svc(svcOne), connect),
		"no access":                           e.guestLease(ofMachine(laptop), "", svc(svcOne), connect),
		"access there is not":                 e.guestLease(ofMachine(laptop), mgrB, svc(svcOne), connect),
		"another service":                     e.guestLease(ofMachine(laptop), mgrA, svc(svcTwo), connect),
		"a machine of another account":        e.guestLease(someoneElse, mgrA, svc(svcOne), connect),
		"the owner":                           e.lease(svc(svcOne), connect),
		"the owner, under a machine's access": e.guestLease(owner, mgrA, svc(svcOne), connect),
		"a guest":                             e.guestLease(guest, mgrA, svc(svcOne), connect),
		"another action":                      e.guestLease(ofMachine(laptop), mgrA, svc(svcOne), protocol.ActAppOpen),
	} {
		if _, err := e.connects(l, l.g.Scopes[0].Resource.ID); resource.CodeOf(err) != resource.ErrNotFound {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := e.connects(e.laptops(), svcTwo); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("a service beside the one its permit names: %v", err)
	}
	if err := e.m.admitGrant(e.guestLease(ofMachine(laptop), mgrA, trm("trm_x"), protocol.ActTerminalAttach).g, true, protocol.ActTerminalAttach, trm("trm_x")); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("a machine at a terminal: %v", err)
	}
	e.setNow(e.now().Add(time.Hour))
	if _, err := e.connects(e.laptops(), svcOne); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("access that has ended: %v", err)
	}
}

func TestAServiceOpenToAllIsForTheMachinesListedThen(t *testing.T) {
	parallel(t)
	e := newServedEnv(t)
	succeeded(t, "link.grant to all", e.access(resource.OpLinkGrant, svc(svcOne), wire.LinkGrantArgs{Rev: e.m.AccessRev(), GrantID: mgrB,
		Display: "All machines", Grantee: wire.MachineGrantee{Kind: wire.GranteeNetwork}, NotAfter: e.now().Add(time.Hour).UnixMilli()}))
	by := func(machine string) (*ServiceStream, error) {
		return e.connects(e.guestLease(ofMachine(machine), mgrB, svc(svcOne), protocol.ActServiceConnect), svcOne)
	}
	e.m.SetProven(network{ms: []lock.RosterMachine{{ID: "m_desk", KeyVersion: 1}}})
	s, err := by("m_desk")
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if !answers(s) {
		t.Error("no answer from the service")
	}
	if _, err := by(laptop); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("a machine that is not listed: %v", err)
	}
	e.m.SetProven(network{})
	if _, err := by("m_desk"); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("one that is listed no more: %v", err)
	}
}

// The user who holds the port is looked at each time, not once.
func TestAServiceWhosePortAnotherUserTookIsNotReached(t *testing.T) {
	parallel(t)
	e := newServedEnv(t)
	at := e.row(svcOne).Service.Spec.Upstream.Addr
	e.m.cfg.ProcRoot = fakeProcRoot(t, at.String(), 4242)
	e.serviceIs(svcOne, at, 4242)
	if !answers(e.connected(e.laptops())) {
		t.Fatal("no answer from the service")
	}
	e.m.cfg.ProcRoot = fakeProcRoot(t, at.String(), 4243)
	if _, err := e.connects(e.laptops(), svcOne); resource.CodeOf(err) != resource.ErrForeignListener {
		t.Errorf("another user's program: %v", err)
	}
}

func TestAStreamToAServiceEndsWithItsLease(t *testing.T) {
	parallel(t)
	e := newServedEnv(t)
	ends, stays := e.laptops(), e.laptops()
	over, left := e.connected(ends), e.connected(stays)
	ends.end()
	closes(t, "after its lease", over)
	if !answers(left) {
		t.Error("another lease's stream has ended too")
	}
	if _, err := e.connects(ends, svcOne); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("under a lease that is over: %v", err)
	}
}

func TestADeletedServiceEndsItsStreams(t *testing.T) {
	parallel(t)
	e := newServedEnv(t)
	at := e.row(svcOne).Service.Spec.Upstream.Addr
	e.serviceIs(svcTwo, at, uint32(os.Getuid()))
	succeeded(t, "link.grant", e.giveTo(svcTwo, mgrB, pin(laptop, "Ed25519")))
	s := e.connected(e.laptops())
	beside, err := e.connects(e.guestLease(ofMachine(laptop), mgrB, svc(svcTwo), protocol.ActServiceConnect), svcTwo)
	if err != nil {
		t.Fatal(err)
	}
	defer beside.Close()
	remove := func() Outcome { return e.op(randomID(), resource.OpServiceDelete, svc(svcOne), `{}`) }
	full := filepath.Join(e.dir, state.FileName+".tmp")
	if err := os.Mkdir(full, 0o700); err != nil {
		t.Fatal(err)
	}
	if o := remove(); o.State != resource.OpFailed || !answers(s) {
		t.Errorf("a delete that could not be written: %+v, and the stream answers: %t", o, answers(s))
	}
	if err := os.Remove(full); err != nil {
		t.Fatal(err)
	}
	succeeded(t, "service.delete", remove())
	closes(t, "after the delete", s)
	if !answers(beside) {
		t.Error("another service's stream has ended too")
	}
	if snap, _ := e.m.Snapshot(); slices.ContainsFunc(snap.AttachedBy, func(a wire.Attachment) bool { return a.Resource == svcOne }) {
		t.Errorf("%+v", snap.AttachedBy)
	}
	if _, ok := e.m.register(svcOne, func() {}); ok {
		t.Error("a stream admitted before the delete begins after it")
	}
}

// Under a lease that goes on. Not parallel: it counts what waits for a stream's end by the goroutines' stacks.
func TestAStreamThatIsClosedLeavesNothing(t *testing.T) {
	e := newServedEnv(t)
	l := e.laptops()
	e.connected(l)
	for range 20 {
		_ = e.connected(l).Close()
	}
	var registered, waiting int
	if !eventually(5*time.Second, func() bool {
		e.m.strMu.Lock()
		registered = len(e.m.streams[svcOne])
		e.m.strMu.Unlock()
		var stacks strings.Builder
		_ = pprof.Lookup("goroutine").WriteTo(&stacks, 2)
		waiting = strings.Count(stacks.String(), "(*Manager).openService.func")
		return registered == 1 && waiting == 1
	}) {
		t.Errorf("with one stream open, %d are registered and %d goroutines wait", registered, waiting)
	}
}

func (e *env) journalled(event string) (all []state.Entry) {
	e.t.Helper()
	b, err := os.ReadFile(filepath.Join(e.dir, state.JournalName))
	if err != nil {
		e.t.Fatal(err)
	}
	for line := range bytes.Lines(b) {
		var entry state.Entry
		if err := json.Unmarshal(line, &entry); err != nil {
			e.t.Fatal(err)
		}
		if entry.Event == event {
			entry.Time = time.Time{}
			all = append(all, entry)
		}
	}
	return all
}

func TestTheJournalNamesTheMachineAndAnOwnerAsBefore(t *testing.T) {
	parallel(t)
	e := newServedEnv(t)
	tid := e.createTerminal("t")
	before := len(e.journalled("admission"))
	l := e.laptops()
	e.connected(l)
	e.connected(l)
	other := e.guestLease(ofMachine("m_other"), mgrA, svc(svcOne), protocol.ActServiceConnect)
	_, _ = e.connects(other, svcOne)
	_, owners := e.attach(tid)
	want := []state.Entry{
		{Event: "admission", Principal: "https://cp.example|u_owner|m_laptop", PermitID: l.g.PermitID, Resource: svcOne, Action: "service.connect", Outcome: "admitted"},
		{Event: "admission", Principal: "https://cp.example|u_owner|m_other", PermitID: other.g.PermitID, Resource: svcOne, Action: "service.connect", Outcome: "not_found"},
		{Event: "admission", Principal: "https://cp.example|u_owner", PermitID: owners.g.PermitID, Resource: tid, Action: "terminal.attach", Outcome: "admitted"},
	}
	got, _ := json.Marshal(e.journalled("admission")[before:])
	if w, _ := json.Marshal(want); !bytes.Equal(got, w) {
		t.Errorf("the journal has\n%s\nwant\n%s", got, w)
	}
}

func TestTheMachinesConnectedToAServiceAreListed(t *testing.T) {
	parallel(t)
	e := newServedEnv(t)
	l := e.laptops()
	listed := func() []wire.Attachment { snap, _ := e.m.Snapshot(); return snap.AttachedBy }
	if got := listed(); len(got) != 0 {
		t.Fatalf("before: %+v", got)
	}
	e.connected(l)
	told := e.m.Hello(t.Context()).InventorySeq
	e.connected(l)
	if now := e.m.Hello(t.Context()).InventorySeq; now != told {
		t.Errorf("a connection's second stream is told: %d, and %d before it", now, told)
	}
	if got := listed(); !slices.Equal(got, []wire.Attachment{{Resource: svcOne, Sub: owner.Subject, Machine: laptop, Mode: wire.ModeUse}}) {
		t.Errorf("%+v", got)
	}
	l.end()
	if !eventually(5*time.Second, func() bool { return len(listed()) == 0 }) {
		t.Errorf("after its connection: %+v", listed())
	}
}

// A service that breaks while it is still told more: which of the two ways learns of it first is the kernel's.
func TestAServiceThatBreaksHasNotEndedItsAnswer(t *testing.T) {
	e := newServedEnv(t)
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			_, _ = io.WriteString(c, "half")
			_, _ = io.ReadFull(c, make([]byte, 1000))
			_ = c.(*net.TCPConn).SetLinger(0)
			_ = c.Close()
		}
	}()
	e.serviceIs(svcOne, l.Addr().(*net.TCPAddr).AddrPort(), uint32(os.Getuid()))
	machine := e.laptops()
	for range 200 {
		s := e.connected(machine)
		go func() {
			for {
				if _, err := s.Write(make([]byte, 100)); err != nil {
					return
				}
			}
		}()
		if got, err := io.ReadAll(s); err == nil {
			t.Fatalf("%q passes for whole", got)
		}
		_ = s.Close()
	}
}
