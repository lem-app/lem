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

package host

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Sharing between Lem users, the engine's transport side:
// the verifier's share check, the stream admission of a guest, the view
// stream's own filter (layer 3 of three), and control version 2.

const (
	guestSub = "u_guest"
	shareID  = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9VS"
)

// guestPermit makes the permit a guest's: pv 2, grt, and act.
func guestPermit(act protocol.Action) func(*protocol.ConnectionClaims) {
	return func(c *protocol.ConnectionClaims) {
		c.Subject, c.Version, c.Grant, c.Action = guestSub, protocol.PermitVersionGuest, shareID, act
	}
}

func viewSYN(res string) string {
	return fmt.Sprintf(`{"type":"terminal","resource":%q,"mode":"view","cols":80,"rows":24}`, res)
}

func (h *harness) share(role protocol.Role, life time.Duration) {
	h.res.setShare(protocol.Share{ID: shareID, Subject: guestSub, Resource: protocol.Ref{Kind: protocol.KindTerminal, ID: trmA},
		Role: role, NotAfter: h.cp.cpNow().Add(life)})
}

// quiet reports a frame that arrives on stream within d, if any.
func (b *browser) quiet(stream uint32, d time.Duration) *swsp.Frame {
	deadline := time.After(d)
	for {
		select {
		case f := <-b.frames:
			if f.StreamID == stream {
				return &f
			}
		case <-deadline:
			return nil
		}
	}
}

// A guest permit the CP signed, for a share the engine does not
// hold, admits nothing: the engine is the authority for its shares.
func TestGuestPermitWithoutShareRefused(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{cp: sharingCP})
	b := h.newBrowser(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	h.expectConnError(b.cid)
	for _, s := range h.sent(b.cid) {
		if s == "established" || s == "offer" {
			t.Fatalf("a guest with no share got %q", s)
		}
	}
	// The same permit once the engine holds the share is admitted.
	h.share(protocol.RoleTerminalViewer, time.Hour)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	if _, reset := g.open(1, viewSYN(trmA)); reset != nil {
		t.Fatalf("guest view: %+v", reset)
	}
}

// At the stream, a "Can view" guest's SYN must be mode view; control
// is refused as if the terminal did not exist, and so is any other
// terminal. A guest is never admitted to an operation (ops_test covers the
// owner-only operation path).
func TestGuestStreamAdmission(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{cp: sharingCP})
	h.share(protocol.RoleTerminalViewer, time.Hour)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	if _, reset := g.open(1, terminalSYN(trmA)); reset == nil || reset.Code != "not_found" || reset.Message != "not found" {
		t.Fatalf("a viewer's control SYN: %+v", reset)
	}
	if _, reset := g.open(3, viewSYN(trmB)); reset == nil || reset.Code != "not_found" {
		t.Fatalf("a viewer's SYN for another terminal: %+v", reset)
	}
	if _, reset := g.open(5, `{"type":"http","resource":"`+appA+`"}`); reset == nil || reset.Code != "not_found" {
		t.Fatalf("a viewer's SYN for an app: %+v", reset)
	}
	if _, reset := g.open(7, viewSYN(trmA)); reset != nil {
		t.Fatalf("view: %+v", reset)
	}
	h.res.mu.Lock()
	last := h.res.opens[len(h.res.opens)-1]
	h.res.mu.Unlock()
	if last.mode != AttachView || len(h.res.opens) != 1 {
		t.Fatalf("the resource side was asked for %+v (%d opens)", last, len(h.res.opens))
	}

	// A "Can type" guest may open either mode.
	h.share(protocol.RoleTerminalTypist, time.Hour)
	ty := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalAttach)})
	if _, reset := ty.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("typist control: %+v", reset)
	}
	if _, reset := ty.open(3, viewSYN(trmA)); reset != nil {
		t.Fatalf("typist view: %+v", reset)
	}
}

// Layer 3 alone: the fake terminal echoes whatever reaches it and
// has neither of the resource side's layers, so a view stream's input,
// resize or scroll that got past the host's handler would show. The owner
// asking for view gets the same.
func TestViewStreamFilterAlone(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		filter    bool
		reaches   bool
		permit    func(*protocol.ConnectionClaims)
		withShare bool
	}{
		{"guest viewer", true, false, guestPermit(protocol.ActTerminalView), true},
		{"owner in view mode", true, false, nil, false},
		{"planted: no filter", false, true, guestPermit(protocol.ActTerminalView), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{cp: sharingCP, hooks: hooks{noViewFilter: !tc.filter}})
			if tc.withShare {
				h.share(protocol.RoleTerminalViewer, time.Hour)
			}
			b := h.establish(browserOpts{res: trmA, permitMut: tc.permit})
			if _, reset := b.open(1, viewSYN(trmA)); reset != nil {
				t.Fatalf("view: %+v", reset)
			}
			b.send(1, swsp.FlagDAT, append([]byte{0}, "typed by a viewer"...))
			b.send(1, swsp.FlagDAT, []byte{4, 20, 0, 5, 0})
			f := b.quiet(1, 500*time.Millisecond)
			h.res.mu.Lock()
			resized := len(h.res.resizes) > 0
			h.res.mu.Unlock()
			if got := f != nil || resized; got != tc.reaches {
				t.Fatalf("input or resize reached the terminal: %v (frame %v, resized %v)", got, f, resized)
			}
		})
	}
}

// A view stream's SYN reply carries the size the
// attachment opened at, and each size the resource side follows after it
// comes as tag 7, after the reply. A frame that answers with its own tag
// 7, a resize, input or a scroll reaches nothing: the view filter passes
// only tag 6. A control stream is never given a size: its frame sizes it.
func TestViewStreamSizeMessages(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{cp: sharingCP})
	h.share(protocol.RoleTerminalViewer, time.Hour)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	resp, reset := g.open(1, viewSYN(trmA))
	if reset != nil {
		t.Fatalf("view: %+v", reset)
	}
	var reply struct{ Cols, Rows uint16 }
	if err := json.Unmarshal(resp.Payload, &reply); err != nil || reply.Cols != 97 || reply.Rows != 31 {
		t.Fatalf("SYN reply %s (%v)", resp.Payload, err)
	}
	term := h.res.lastTerm()
	term.follow(120, 40)
	f := g.nextOn(1)
	if c, r, err := wire.DecodeSize(f.Payload); err != nil || c != 120 || r != 40 || f.Flags&(swsp.FlagSYN|swsp.FlagFIN) != 0 {
		t.Fatalf("tag 7: % x (%v)", f.Payload, err)
	}
	for _, p := range [][]byte{wire.EncodeSize(30, 10), {4, 30, 0, 10, 0}, append([]byte{0}, "typed"...), {5, 3, 0}} {
		g.send(1, swsp.FlagDAT, p)
	}
	if f := g.quiet(1, 500*time.Millisecond); f != nil {
		t.Fatalf("a viewer's answer reached the terminal: % x", f.Payload)
	}
	h.res.mu.Lock()
	resized := len(h.res.resizes)
	h.res.mu.Unlock()
	if resized != 0 {
		t.Fatalf("a viewer resized the terminal %d times", resized)
	}

	owner := h.establish(browserOpts{res: trmA})
	if _, reset := owner.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("control: %+v", reset)
	}
	ot := h.res.lastTerm()
	ot.sizeMu.Lock()
	watched := ot.watched
	ot.sizeMu.Unlock()
	if watched {
		t.Fatal("a control stream follows the window's size")
	}
}

// policy.revoke's grants, on a version-2 session,
// delete the share and close the guest's connection at once; the owner's
// stays.
func TestRevokeGrantsClosesGuest(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{cp: sharingCP})
	h.share(protocol.RoleTerminalViewer, time.Hour)
	owner := h.establish(browserOpts{res: trmA})
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	if _, reset := g.open(1, viewSYN(trmA)); reset != nil {
		t.Fatalf("view: %+v", reset)
	}
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{}, Grants: []string{shareID}})
	if got := h.waitClosed(g.cid); got != "closed:revoked" && !strings.HasPrefix(got, "closed:") {
		t.Fatalf("guest connection: %s", got)
	}
	h.res.mu.Lock()
	revoked := append([]string(nil), h.res.revokedShares...)
	h.res.mu.Unlock()
	if len(revoked) != 1 || revoked[0] != shareID {
		t.Fatalf("shares revoked: %v", revoked)
	}
	time.Sleep(200 * time.Millisecond)
	for _, s := range h.sent(owner.cid) {
		if strings.HasPrefix(s, "closed:") || strings.HasPrefix(s, "error:") {
			t.Fatalf("the owner's connection ended: %s", s)
		}
	}
}

// A share the engine drops (its resource ended, a renewal shortened it)
// ends the guest's connection through OnSharesChanged, with no word from
// the control plane.
func TestShareRemovedEndsGuest(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{cp: sharingCP})
	h.share(protocol.RoleTerminalViewer, time.Hour)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	if _, reset := g.open(1, viewSYN(trmA)); reset != nil {
		t.Fatalf("view: %+v", reset)
	}
	if err := h.res.RevokeShares([]string{shareID}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if got := h.waitClosed(g.cid); !strings.HasPrefix(got, "closed:") {
		t.Fatalf("guest connection: %s", got)
	}
}

// The engine keeps the share and ends an open view at its not_after on
// its own clock, with the control plane silent and the lease still live.
func TestShareExpiryEndsAnOpenView(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{fakeClock: true, cp: sharingCP})
	h.barrier() // CP time is anchored: the share's not_after is on the engine's clock
	h.share(protocol.RoleTerminalViewer, 100*time.Second)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	if _, reset := g.open(1, viewSYN(trmA)); reset != nil {
		t.Fatalf("view: %+v", reset)
	}
	h.clock.Advance(99 * time.Second)
	if _, reset := g.open(3, viewSYN(trmA)); reset != nil {
		t.Fatalf("a view 1 s before the share's not_after was refused: %+v", reset)
	}
	h.clock.Advance(time.Second)
	if got := h.waitClosed(g.cid); !strings.HasPrefix(got, "closed:") {
		t.Fatalf("at the share's not_after: want the guest's connection closed, got %s", got)
	}
}

// Control version 2: the engine offers [1, 2, 3, 4, 5] (3: app
// discovery; 4: sharing apps; 5: the ICE restart); a session
// at 2 carries the snapshot's grants and attached_by; a session at 1 never
// does, and a version-2 member on it is a protocol violation.
func TestControlVersionTwo(t *testing.T) {
	t.Parallel()
	grants := []wire.ShareItem{{ID: shareID, Resource: trmA, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestSub},
		Role: string(protocol.RoleTerminalViewer), NotAfter: time.Now().Add(time.Hour).UnixMilli()}}
	attached := []wire.Attachment{{Resource: trmA, Sub: guestSub, Mode: "view"}}
	setRes := func(r *fakeResources) { r.grants, r.attached = grants, attached }

	h := newHarness(t, harnessOpts{res: setRes, cp: sharingCP})
	h.cp.mu.Lock()
	hello := h.cp.hello
	h.cp.mu.Unlock()
	if fmt.Sprint(hello.Proto) != "[1 2 3 4 5]" || hello.V != 1 {
		t.Fatalf("hello: proto %v v %d", hello.Proto, hello.V)
	}
	snap := h.expect(func(v any) bool { _, ok := v.(*wire.InventorySnapshot); return ok }, "snapshot").(*wire.InventorySnapshot)
	if snap.V != 2 || len(snap.Grants) != 1 || len(snap.AttachedBy) != 1 {
		t.Fatalf("v2 snapshot: v %d grants %v attached %v", snap.V, snap.Grants, snap.AttachedBy)
	}

	h1 := newHarness(t, harnessOpts{res: setRes})
	snap = h1.expect(func(v any) bool { _, ok := v.(*wire.InventorySnapshot); return ok }, "snapshot").(*wire.InventorySnapshot)
	if snap.V != 1 || snap.Grants != nil || snap.AttachedBy != nil {
		t.Fatalf("v1 snapshot: v %d grants %v attached %v", snap.V, snap.Grants, snap.AttachedBy)
	}
	// policy.revoke with grants, on a version-1 session.
	s := h1.session()
	s.sendRaw(websocket.TextMessage, []byte(`{"v":1,"type":"policy.revoke","id":"01J00000000000000000000000","epoch":0,"permit_ids":[],"grants":["`+shareID+`"]}`))
	select {
	case <-s.closed:
	case <-time.After(waitLong):
		t.Fatal("a v2 member on a v1 session was accepted")
	}
	if code := s.code.Load(); code != wire.CloseProtocol {
		t.Fatalf("close code %d", code)
	}
	h1.nextSession()
	// A v2-tagged message on a v1 session, though v2 is otherwise valid.
	s = h1.session()
	s.sendRaw(websocket.TextMessage, []byte(`{"v":2,"type":"policy.revoke","id":"01J00000000000000000000000","epoch":0,"permit_ids":[]}`))
	select {
	case <-s.closed:
	case <-time.After(waitLong):
		t.Fatal("a v2 message on a v1 session was accepted")
	}
}

// sharingCP has the fake control plane answer hello with sharing's
// version.
func sharingCP(cp *fakeCP) { cp.helloAckProto = wire.VersionSharing }

// On a session at version 1 sharing is dark on
// the engine too: a guest permit for a share the engine holds is refused,
// and so is the owner's view SYN; a session that drops to version 1 ends
// the guest's connection and not the owner's.
func TestSharingDarkOnVersionOneSession(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{})
	h.share(protocol.RoleTerminalViewer, time.Hour)
	b := h.newBrowser(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	h.expectConnError(b.cid)
	owner := h.establish(browserOpts{res: trmA})
	if _, reset := owner.open(1, viewSYN(trmA)); reset == nil || reset.Code != "not_found" {
		t.Fatalf("a view SYN on a version-1 session: %+v", reset)
	}

	// The guest's connection.closed reaches the new session: its leases
	// are re-checked only once it serves. beforeServe holds the new
	// session between its handshake and serving, where the re-check was
	// (and the report, with no session to send it on, was lost), long
	// enough for any close started there to have been reported.
	//
	// And there is no moment at which the new session is in force (its
	// version ends every guest lease) while the guest's connection is
	// still open: the session was installed at
	// hello_ack, its leases re-checked only once it served, with the
	// optional cp_clock_regression send (up to 10 s) in between.
	var hold atomic.Bool
	var h2 *harness
	var gcid string // set before hold
	var window atomic.Value
	h = newHarness(t, harnessOpts{cp: sharingCP, hooks: hooks{beforeServe: func() {
		if !hold.Load() {
			return
		}
		time.Sleep(300 * time.Millisecond)
		a := h2.engine
		a.mu.Lock()
		_, open := a.conns[gcid]
		a.mu.Unlock()
		if open && !a.verifier.Sharing() {
			window.Store("the new session's version was in force while the guest's connection was open")
		}
	}}})
	h2 = h
	h.share(protocol.RoleTerminalViewer, time.Hour)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	owner = h.establish(browserOpts{res: trmA})
	h.cp.mu.Lock()
	h.cp.helloAckProto = wire.Version
	h.cp.mu.Unlock()
	gcid = g.cid
	hold.Store(true)
	h.session().close(wire.CloseReauth)
	h.nextSession()
	if got := h.waitClosed(g.cid); !strings.HasPrefix(got, "closed:") {
		t.Fatalf("the guest's connection after a version-1 session: %s", got)
	}
	if w := window.Load(); w != nil {
		t.Fatalf("%s", w)
	}
	time.Sleep(200 * time.Millisecond)
	for _, s := range h.sent(owner.cid) {
		if strings.HasPrefix(s, "closed:") || strings.HasPrefix(s, "error:") {
			t.Fatalf("the owner's connection ended: %s", s)
		}
	}
}

// A new session re-anchors CP time; a guest's
// expiry timer follows it. The CP's clock moves an hour less two seconds
// ahead across a reconnect: the hour-long share now ends in two seconds.
func TestGuestExpiryFollowsReanchor(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{cp: sharingCP})
	h.share(protocol.RoleTerminalViewer, time.Hour)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	if _, reset := g.open(1, viewSYN(trmA)); reset != nil {
		t.Fatalf("view: %+v", reset)
	}
	h.cp.mu.Lock()
	h.cp.serverSkew = time.Hour - 2*time.Second
	h.cp.mu.Unlock()
	h.session().close(wire.CloseReauth)
	h.nextSession()
	if got := h.waitClosed(g.cid); !strings.HasPrefix(got, "closed:") {
		t.Fatalf("the guest outlived its share's not_after in re-anchored CP time: %s", got)
	}
}

// A connection that ends while no control session
// serves is reported on the next one. Its lease ends between sessions
// (beforeServe holds the new one after its handshake, and the clock
// passes the lease's end there); connection.closed used to be dropped,
// and the control plane kept the connection until it timed out.
func TestClosedBetweenSessionsIsReported(t *testing.T) {
	t.Parallel()
	var hold atomic.Bool
	var h2 *harness
	var cid string // set before hold
	h := newHarness(t, harnessOpts{fakeClock: true, hooks: hooks{beforeServe: func() {
		if !hold.Load() {
			return
		}
		h2.clock.Advance(protocol.LeaseDuration + time.Second)
		deadline := time.Now().Add(waitLong)
		for time.Now().Before(deadline) {
			a := h2.engine
			a.mu.Lock()
			_, open := a.conns[cid]
			a.mu.Unlock()
			if !open {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		time.Sleep(200 * time.Millisecond) // its report made, with no session
	}}})
	h2 = h
	b := h.establish(browserOpts{res: trmA})
	cid = b.cid
	hold.Store(true)
	h.session().close(4000)
	h.nextSession()
	if got := h.waitClosed(b.cid); got != "closed:lease" {
		t.Fatalf("the connection that ended between sessions: %s", got)
	}
}
