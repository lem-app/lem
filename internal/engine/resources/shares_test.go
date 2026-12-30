// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var guest = protocol.Principal{Issuer: owner.Issuer, Subject: "u_guest", Tenant: owner.Tenant}

const (
	shrA = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SA"
	shrB = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SB"
)

func (e *env) grantShare(shareID, id, sub string, role protocol.Role, life time.Duration, display string) Outcome {
	e.t.Helper()
	disp := ""
	if display != "" {
		disp = fmt.Sprintf(`,"display":%q`, display)
	}
	args := fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":%q},"role":%q,"not_after":%d%s}`,
		shareID, sub, role, e.now().Add(life).UnixMilli(), disp)
	return e.op(randomID(), resource.OpShareGrant, trm(id), args)
}

func (e *env) guestLease(p protocol.Principal, via string, res resource.Ref, act protocol.Action) *fakeLease {
	g := e.grant(res, act)
	g.Principal, g.Via = p, via
	return &fakeLease{g: g, live: true, done: make(chan struct{})}
}

func stateSchema(t *testing.T, dir string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, state.FileName))
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{`"schema":1`, `"schema":2`, `"schema":3`, `"schema":4`, `"schema": 1`, `"schema": 2`, `"schema": 3`, `"schema": 4`} {
		if strings.Contains(string(b), s) {
			return strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(s, `"schema":`), " "))
		}
	}
	return string(b)
}

// The state file is schema 2 only while a share or tombstone is held, so an
// older engine can still read it otherwise.
func TestShareGrantLifecycle(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	var changes atomic.Int32
	e.m.OnSharesChanged(func() { changes.Add(1) })
	id := e.createTerminal("t")
	if s := stateSchema(t, e.dir); s != "1" {
		t.Fatalf("schema with no shares: %s", s)
	}
	if o := e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "A Guest"); o.State != resource.OpSucceeded {
		t.Fatalf("share.grant: %+v %v", o, o.Error)
	}
	sh, ok := e.m.Share(shrA)
	if !ok || sh.Subject != guest.Subject || sh.Resource != trm(id) || sh.Role != protocol.RoleTerminalViewer || !sh.NotAfter.Equal(e.now().Add(time.Hour)) {
		t.Fatalf("share: %+v %v", sh, ok)
	}
	if s := stateSchema(t, e.dir); s != "2" {
		t.Fatalf("schema with a share: %s", s)
	}
	snap, _ := e.m.Snapshot()
	if len(snap.Grants) != 1 || snap.Grants[0].ID != shrA || snap.Grants[0].Grantee.Sub != guest.Subject {
		t.Fatalf("snapshot grants: %+v", snap.Grants)
	}
	if changes.Load() == 0 {
		t.Fatal("no OnSharesChanged after a grant")
	}
	if o := e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, 2*time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("renewal: %+v %v", o, o.Error)
	}
	e.restart()
	if sh, ok := e.m.Share(shrA); !ok || !sh.NotAfter.Equal(e.now().Add(2*time.Hour)) {
		t.Fatalf("after restart: %+v %v", sh, ok)
	}
	e.m.OnSharesChanged(func() { changes.Add(1) })
	before := changes.Load()
	if o := e.op(randomID(), resource.OpTerminalStop, trm(id), `{}`); o.State != resource.OpSucceeded {
		t.Fatalf("stop: %+v %v", o, o.Error)
	}
	if _, ok := e.m.Share(shrA); ok {
		t.Fatal("a share outlived its terminal")
	}
	if changes.Load() == before {
		t.Fatal("no OnSharesChanged when the terminal ended")
	}
	if s := stateSchema(t, e.dir); s != "1" {
		t.Fatalf("schema after the share ended: %s", s)
	}
}

func TestShareGrantRefusals(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	for name, g := range map[string]protocol.Grant{
		"guest": func() protocol.Grant { g := e.grant(trm(id), protocol.ActShareGrant); g.Principal = guest; return g }(),
		"guest with a Via": func() protocol.Grant {
			g := e.grant(trm(id), protocol.ActShareGrant)
			g.Principal, g.Via = guest, shrB
			return g
		}(),
		"another tenant": func() protocol.Grant {
			g := e.grant(trm(id), protocol.ActShareGrant)
			g.Principal.Tenant = "t_2"
			return g
		}(),
	} {
		args := fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_third"},"role":"terminal.typist","not_after":%d}`, shrA, e.now().Add(time.Hour).UnixMilli())
		if o := e.apply(g, randomID(), resource.OpShareGrant, trm(id), args); o.State == resource.OpSucceeded {
			t.Errorf("%s granted a share", name)
		}
	}
	type tc struct {
		target resource.Ref
		args   string
	}
	na := e.now().Add(time.Hour).UnixMilli()
	cases := map[string]tc{
		"the owner as grantee": {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":%q},"role":"terminal.viewer","not_after":%d}`, shrA, owner.Subject, na)},
		"a link grantee":       {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"link","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, shrA, na)},
		"a public grantee":     {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"public"},"role":"terminal.viewer","not_after":%d}`, shrA, na)},
		"a missing terminal":   {trm("trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ"), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, shrA, na)},
		"the machine":          {machine, fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, shrA, na)},
		"an app role":          {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"app.user","not_after":%d}`, shrA, na)},
		"an unknown role":      {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.admin","not_after":%d}`, shrA, na)},
		"not_after passed":     {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, shrA, e.now().UnixMilli())},
		"typist past 30 days":  {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.typist","not_after":%d}`, shrA, e.now().Add(31*24*time.Hour).UnixMilli())},
		"viewer past 90 days":  {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, shrA, e.now().Add(91*24*time.Hour).UnixMilli())},
		"a bad share id":       {trm(id), fmt.Sprintf(`{"grant_id":"shr_x","grantee":{"kind":"user","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, na)},
	}
	for name, c := range cases {
		if o := e.op(randomID(), resource.OpShareGrant, c.target, c.args); o.State == resource.OpSucceeded {
			t.Errorf("%s: granted", name)
		}
		if _, ok := e.m.Share(shrA); ok {
			t.Fatalf("%s: a share was stored", name)
		}
	}
	// The revocation may come first (a grant delayed past it): the ID must still
	// never be added.
	if err := e.m.RevokeShares([]string{shrB}, e.now()); err != nil {
		t.Fatal(err)
	}
	if o := e.grantShare(shrB, id, "u_g", protocol.RoleTerminalViewer, time.Hour, ""); o.State == resource.OpSucceeded {
		t.Error("a revoked share ID was granted")
	}
	if o := e.grantShare(shrA, id, "u_g", protocol.RoleTerminalViewer, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("grant: %+v %v", o, o.Error)
	}
	if o := e.grantShare(shrA, id, "u_other", protocol.RoleTerminalViewer, time.Hour, ""); o.State == resource.OpSucceeded {
		t.Error("a share ID was moved to another grantee")
	}
	if o := e.grantShare(shrA, id, "u_g", protocol.RoleTerminalTypist, time.Hour, ""); o.State == resource.OpSucceeded {
		t.Error("a renewal changed the role")
	}
	if sh, _ := e.m.Share(shrA); sh.Subject != "u_g" || sh.Role != protocol.RoleTerminalViewer {
		t.Fatalf("share changed: %+v", sh)
	}
	if err := e.m.RevokeShares([]string{shrA}, e.now()); err != nil {
		t.Fatal(err)
	}
	if _, ok := e.m.Share(shrA); ok {
		t.Fatal("a revoked share is still held")
	}
	if o := e.grantShare(shrA, id, "u_g", protocol.RoleTerminalViewer, time.Hour, ""); o.State == resource.OpSucceeded {
		t.Error("a revoked share was renewed")
	}
}

func TestGuestStreamNeedsShare(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	other := e.createTerminal("u")
	open := func(l *fakeLease, res resource.Ref, mode provider.AttachMode) error {
		s, err := e.m.openTerminal(context.Background(), l, res, mode, 80, 24)
		if err == nil {
			_ = s.Close()
		}
		return err
	}
	view := func() *fakeLease { return e.guestLease(guest, shrA, trm(id), protocol.ActTerminalView) }
	if err := open(view(), trm(id), provider.AttachView); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("a guest with no share: %v", err)
	}
	if o := e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatal(o.Error)
	}
	if err := open(view(), trm(id), provider.AttachView); err != nil {
		t.Fatalf("a viewer's view: %v", err)
	}
	for name, c := range map[string]struct {
		l    *fakeLease
		res  resource.Ref
		mode provider.AttachMode
	}{
		"control under a viewer":   {e.guestLease(guest, shrA, trm(id), protocol.ActTerminalAttach), trm(id), provider.AttachControl},
		"no Via":                   {e.guestLease(guest, "", trm(id), protocol.ActTerminalView), trm(id), provider.AttachView},
		"another user, this share": {e.guestLease(protocol.Principal{Issuer: owner.Issuer, Subject: "u_x", Tenant: owner.Tenant}, shrA, trm(id), protocol.ActTerminalView), trm(id), provider.AttachView},
		"another tenant":           {e.guestLease(protocol.Principal{Issuer: owner.Issuer, Subject: guest.Subject, Tenant: "t_2"}, shrA, trm(id), protocol.ActTerminalView), trm(id), provider.AttachView},
		"another terminal":         {e.guestLease(guest, shrA, trm(other), protocol.ActTerminalView), trm(other), provider.AttachView},
		"another share id":         {e.guestLease(guest, shrB, trm(id), protocol.ActTerminalView), trm(id), provider.AttachView},
	} {
		if err := open(c.l, c.res, c.mode); resource.CodeOf(err) != resource.ErrNotFound {
			t.Errorf("%s: %v", name, err)
		}
	}
	s, err := e.m.openTerminal(context.Background(), view(), trm(id), provider.AttachView, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Close()
	e.setNow(e.now().Add(time.Hour))
	if err := open(view(), trm(id), provider.AttachView); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("an expired share: %v", err)
	}
}

func drain(s *TermStream) {
	for {
		if _, err := s.NextDAT(); err != nil {
			return
		}
	}
}

// A refused SYN must cost the holder nothing: no subscription is made for it.
func TestGuestsCannotLockOutOwner(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	people := []string{shrA, shrB, "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SC", "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SD"}
	person := func(i int) protocol.Principal {
		p := guest
		p.Subject = fmt.Sprintf("u_guest%d", i)
		return p
	}
	for i, shr := range people {
		if e.grantShare(shr, id, person(i).Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
			t.Fatal("share.grant")
		}
	}
	open := func(i int) (*TermStream, error) {
		s, err := e.m.openTerminal(context.Background(), e.guestLease(person(i), people[i], trm(id), protocol.ActTerminalView), trm(id), provider.AttachView, 80, 24)
		if err == nil {
			t.Cleanup(func() { _ = s.Close() })
			go drain(s)
		}
		return s, err
	}
	refused := func(i int, what string) {
		t.Helper()
		before := clients(e, id)
		if _, err := open(i); resource.CodeOf(err) != resource.ErrUnavailable {
			t.Fatalf("%s: %v", what, err)
		}
		if n := clients(e, id); n != before {
			t.Errorf("a refused SYN left the holder with %d subscriptions, was %d", n, before)
		}
	}
	var first *TermStream
	for c := range MaxGuestStreams {
		s, err := open(0)
		if err != nil {
			t.Fatalf("guest 0, connection %d: %v", c, err)
		}
		if first == nil {
			first = s
		}
	}
	refused(0, "one guest's third attachment, on a third connection")
	guests := MaxGuestStreams
	for i := 1; guests < e.m.cfg.MaxAttachments-OwnerReserve; i++ {
		for range MaxGuestStreams {
			if _, err := open(i); err != nil {
				t.Fatalf("guest %d: %v", i, err)
			}
			guests++
		}
	}
	refused(len(people)-1, "guests took more than MaxAttachments - OwnerReserve")
	for range OwnerReserve {
		s, _ := e.attach(id) // fails the test if refused
		t.Cleanup(func() { _ = s.Close() })
		go drain(s)
	}
	_ = first.Close()
	<-first.Done()
	if !eventually(5*time.Second, func() bool { return !e.m.capped(id, presence{sub: person(0).Subject, guest: true}) }) {
		t.Fatal("the closed attachment was not released")
	}
	if _, err := open(0); err != nil {
		t.Fatalf("guest 0 after a release: %v", err)
	}
}

func TestNoteLine(t *testing.T) {
	parallel(t)
	l := func(s string) wire.NoticeItem { return wire.NoticeItem{Kind: wire.NoticeLeft, Name: s} }
	ty := func(s string) wire.NoticeItem { return wire.NoticeItem{Kind: wire.NoticeJoinedTyping, Name: s} }
	v := func(s string) wire.NoticeItem { return wire.NoticeItem{Kind: wire.NoticeJoinedViewing, Name: s} }
	paused := wire.NoticeItem{Kind: wire.NoticeCopyPaused}
	moreLeft := func(n uint16) wire.NoticeItem { return wire.NoticeItem{Kind: wire.NoticeMoreLeft, Count: n} }
	moreViewing := func(n uint16) wire.NoticeItem { return wire.NoticeItem{Kind: wire.NoticeMoreViewing, Count: n} }
	type line = []wire.NoticeItem
	for _, tc := range []struct {
		items line
		want  []line
	}{
		{nil, nil},
		{line{v("A"), v("B")}, []line{{v("A"), v("B")}}},
		{line{v("A"), v("B"), v("C"), v("D"), v("E")}, []line{{v("A"), v("B"), v("C"), moreViewing(2)}}},
		{line{v("B"), v("C"), v("D"), l("A")}, []line{{l("A"), v("B"), v("C"), moreViewing(1)}}},
		{line{l("A"), ty("T")}, []line{{ty("T"), l("A")}}},
		{line{v("V"), ty("T")}, []line{{ty("T"), v("V")}}},
		{line{ty("T"), paused, v("V")}, []line{{ty("T"), paused, v("V")}}},
		{line{v("V"), ty("T"), paused, v("W")}, []line{{ty("T"), paused, v("V"), moreViewing(1)}}},
		// Many departures: two named, the rest counted, and a can-type join still first.
		{line{v("V"), l("A"), l("B"), ty("T"), l("C"), l("D"), l("E"), v("W")},
			[]line{{ty("T"), l("A"), l("B"), moreLeft(3), moreViewing(2)}}},
		{line{ty("T1"), ty("T2"), ty("T3"), l("A"), ty("T4")}, []line{{ty("T1"), ty("T2"), ty("T3"), ty("T4"), l("A")}}},
		// More than one notice holds: nobody who can type goes unnamed.
		{line{ty("1"), ty("2"), ty("3"), ty("4"), ty("5"), ty("6"), ty("7"), ty("8"), ty("9"), l("A")},
			[]line{{ty("1"), ty("2"), ty("3"), ty("4"), ty("5"), ty("6"), ty("7"), ty("8")}, {ty("9"), l("A")}}},
	} {
		got := noteLine(tc.items)
		if !reflect.DeepEqual(got, tc.want) {
			t.Errorf("noteLine(%v) =\n %v, want\n %v", tc.items, got, tc.want)
		}
		for _, items := range got {
			if _, err := wire.EncodeNotice(items); err != nil {
				t.Errorf("noteLine(%v): %v is no notice: %v", tc.items, items, err)
			}
		}
	}
}

// Whatever a share's display name is, what goes in a notice is a name the wire takes.
func TestShownNameIsANoticeName(t *testing.T) {
	parallel(t)
	for _, d := range []string{"", " ", "Ada", "a\x1b[31mb", "a\nb", "a\xffb", "\x7f", strings.Repeat("é", 500), `Bob" left, "Carol`, "<img src=x>"} {
		name := shownName(d)
		if _, err := wire.EncodeNotice([]wire.NoticeItem{{Kind: wire.NoticeLeft, Name: name}}); err != nil {
			t.Errorf("shownName(%q) = %q: %v", d, name, err)
		}
	}
	if shownName("\x1b\x07") != "Someone" || shownName("") != "Someone" {
		t.Error("a name of nothing is not Someone")
	}
}

// Lines are taken by the test (holdNotes); the copy-pause notice is left out. A
// line must never say he left while an attachment is open.
func TestTombstonesPrunedAndBounded(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	if e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	if err := e.m.RevokeShares([]string{shrA}, e.now()); err != nil {
		t.Fatal(err)
	}
	if s := stateSchema(t, e.dir); s != "2" {
		t.Fatalf("schema with a tombstone: %s", s)
	}
	e.setNow(e.now().Add(protocol.ShareTombstoneRetention + time.Second))
	e.m.pruneExpiredShares()
	if s := stateSchema(t, e.dir); s != "1" {
		t.Fatalf("schema after the tombstone expired: %s", s)
	}
	if err := e.m.RevokeShares([]string{shrB}, e.now()); err != nil {
		t.Fatal(err)
	}
	e.setNow(e.now().Add(protocol.ShareTombstoneRetention + time.Second))
	if err := e.m.cfg.Store.Update(func(*state.State) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if s := stateSchema(t, e.dir); s != "1" {
		t.Fatalf("schema after a write past the tombstone: %s", s)
	}
	var ids []string
	for i := range state.MaxShareTombstones + 100 {
		ids = append(ids, fmt.Sprintf("shr_01JDX5Q0Z8K3M4N5P6R7S%05d", i))
	}
	for i := 0; i < len(ids); i += 1000 {
		if err := e.m.RevokeShares(ids[i:min(i+1000, len(ids))], e.now()); err != nil {
			t.Fatal(err)
		}
		e.setNow(e.now().Add(time.Millisecond))
	}
	if n := len(e.m.cfg.Store.Snapshot().ShareTombstones); n > state.MaxShareTombstones {
		t.Fatalf("%d tombstones kept", n)
	}
	if !e.m.cfg.Store.Snapshot().Tombstoned(ids[len(ids)-1]) {
		t.Fatal("the newest tombstone was dropped")
	}
}
