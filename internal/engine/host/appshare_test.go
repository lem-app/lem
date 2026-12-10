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
	"fmt"
	"testing"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Sharing apps (ADR-0013), the engine's transport side: control version
// 4, the guest limits, the held guest's answers, and the methods no app
// stream carries.

// appSharingCP has the fake control plane answer hello with version 4.
func appSharingCP(cp *fakeCP) { cp.helloAckProto = wire.VersionAppSharing }

// shareApp gives the guest a "Can use" share of appA.
func (h *harness) shareApp(life time.Duration) {
	h.res.setShare(protocol.Share{ID: shareID, Subject: guestSub, Resource: protocol.Ref{Kind: protocol.KindApp, ID: appA},
		Role: protocol.RoleAppUser, NotAfter: h.cp.cpNow().Add(life)})
}

func appHTTPSYN(method, path string) string {
	return fmt.Sprintf(`{"type":"http","resource":%q,"method":%q,"pathname":%q}`, appA, method, path)
}

// get sends a GET of path on stream (SYN|FIN: no body) and reads the
// response: status, Content-Type and body.
func (b *browser) get(stream uint32, path string) (int, string, string) {
	b.h.t.Helper()
	b.send(stream, swsp.FlagSYN|swsp.FlagFIN, []byte(appHTTPSYN("GET", path)))
	meta, body := b.response(stream)
	ct, _ := meta.Headers["Content-Type"].(string)
	return meta.Status, ct, body
}

// SA-03: the engine offers version 4 (and 5, ADR-0017), and a guest of an app is admitted
// only on a session at it; at 3 the guest permit for a share the engine
// holds admits nothing, and the owner is unaffected.
func TestAppGuestNeedsVersionFour(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: appSharingCP})
	h.cp.mu.Lock()
	hello := h.cp.hello
	h.cp.mu.Unlock()
	if fmt.Sprint(hello.Proto) != "[1 2 3 4 5]" {
		t.Fatalf("hello.proto %v", hello.Proto)
	}
	h.shareApp(time.Hour)
	g := h.establish(browserOpts{res: appA, permitMut: guestPermit(protocol.ActAppOpen)})
	if status, _, body := g.get(1, "/hello"); status != 200 || body != "hello /hello" {
		t.Fatalf("an app guest at v4: %d %q", status, body)
	}

	h3 := newHarness(t, harnessOpts{cp: func(cp *fakeCP) { cp.helloAckProto = wire.VersionDiscovery }})
	h3.shareApp(time.Hour)
	b := h3.newBrowser(browserOpts{res: appA, permitMut: guestPermit(protocol.ActAppOpen)})
	h3.expectConnError(b.cid)
	for _, s := range h3.sent(b.cid) {
		if s == "established" || s == "offer" {
			t.Fatalf("SECURE: an app guest on a v3 session got %q", s)
		}
	}
	owner := h3.establish(browserOpts{res: appA})
	if status, _, body := owner.get(1, "/hello"); status != 200 || body != "hello /hello" {
		t.Fatalf("the owner at v3: %d %q", status, body)
	}
}

// Below v4, a snapshot carries neither a grant's held nor an app's
// attached_by entries (mode use); at v4 it carries both.
func TestSnapshotBelowVersionFour(t *testing.T) {
	grants := []wire.ShareItem{{ID: shareID, Resource: appA, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestSub},
		Role: string(protocol.RoleAppUser), NotAfter: time.Now().Add(time.Hour).UnixMilli(), Held: wire.HeldListenerChanged}}
	attached := []wire.Attachment{{Resource: trmA, Sub: guestSub, Mode: "view"}, {Resource: appA, Sub: guestSub, Mode: wire.ModeUse}}
	setRes := func(r *fakeResources) { r.grants, r.attached = grants, attached }
	snapOf := func(h *harness) *wire.InventorySnapshot {
		return h.expect(func(v any) bool { _, ok := v.(*wire.InventorySnapshot); return ok }, "snapshot").(*wire.InventorySnapshot)
	}
	s3 := snapOf(newHarness(t, harnessOpts{res: setRes, cp: func(cp *fakeCP) { cp.helloAckProto = wire.VersionDiscovery }}))
	if len(s3.Grants) != 1 || s3.Grants[0].Held != "" || len(s3.AttachedBy) != 1 || s3.AttachedBy[0].Mode != "view" {
		t.Fatalf("v3 snapshot: grants %+v attached %+v", s3.Grants, s3.AttachedBy)
	}
	if grants[0].Held == "" {
		t.Fatal("the resource side's grants were changed in place")
	}
	s4 := snapOf(newHarness(t, harnessOpts{res: setRes, cp: appSharingCP}))
	if len(s4.Grants) != 1 || s4.Grants[0].Held != wire.HeldListenerChanged || len(s4.AttachedBy) != 2 {
		t.Fatalf("v4 snapshot: grants %+v attached %+v", s4.Grants, s4.AttachedBy)
	}
}

// ADR-0013 §5.2: a guest whose grant is held gets, for an HTTP request, a
// 502 text/plain "app changed", and for a WebSocket a reset unavailable
// "app changed".
func TestHeldGuestAnswers(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: appSharingCP})
	h.shareApp(time.Hour)
	g := h.establish(browserOpts{res: appA, permitMut: guestPermit(protocol.ActAppOpen)})
	h.res.mu.Lock()
	h.res.openErr = resource.AppChanged()
	h.res.mu.Unlock()
	if status, ct, body := g.get(1, "/hello"); status != 502 || ct != "text/plain; charset=utf-8" || body != wire.AppChangedText {
		t.Fatalf("a held guest's request: %d %q %q", status, ct, body)
	}
	_, reset := g.open(3, `{"type":"websocket","resource":"`+appA+`","pathname":"/ws"}`)
	if reset == nil || reset.Code != "unavailable" || reset.Message != wire.AppChangedText {
		t.Fatalf("a held guest's WebSocket: %+v", reset)
	}
}

// ADR-0013 §6.3: CONNECT, TRACE and TRACK are reset invalid_argument for
// everyone, in any letter case, before the resource side is asked.
func TestRefusedMethodsAreReset(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: appSharingCP})
	owner := h.establish(browserOpts{res: appA})
	for i, m := range []string{"CONNECT", "connect", "TRACE", "trace", "TRACK", "Track"} {
		_, reset := owner.open(uint32(2*i+1), appHTTPSYN(m, "/hello"))
		if reset == nil || reset.Code != "invalid_argument" {
			t.Fatalf("SECURE: %s: %+v", m, reset)
		}
	}
	h.res.mu.Lock()
	opens := len(h.res.opens)
	h.res.mu.Unlock()
	if opens != 0 {
		t.Fatalf("SECURE: the resource side was asked for %d refused requests", opens)
	}
}

// SA-06 as the engine wires it: a guest's app connection counts in the
// guest budgets besides the owner's, so a guest at his limit is refused
// busy while the owner, on the same app, is not. Without the guest
// budgets the guest's stream is admitted (the control removed).
func TestGuestBudgetsWired(t *testing.T) {
	for _, removed := range []bool{false, true} {
		person := session.NewBudget(2, 1<<30)
		h := newHarness(t, harnessOpts{cp: appSharingCP, hooks: hooks{noGuestBudgets: removed,
			guestBudget: func(kind string) *session.Budget {
				if kind == "person" {
					return person
				}
				return nil
			}}})
		h.shareApp(time.Hour)
		g := h.establish(browserOpts{res: appA, permitMut: guestPermit(protocol.ActAppOpen)})
		owner := h.establish(browserOpts{res: appA})
		stuckPOST(g, 1)
		stuckPOST(g, 3)
		stuckPOST(owner, 1)
		stuckPOST(owner, 3)
		stuckPOST(owner, 5)
		waitUntil(t, "five streams held", func() bool { n, _ := h.engine.streams.Held(); return n == 5 })
		stuckPOST(g, 5)
		if removed {
			// The attack the budgets stop: the guest's third stream is
			// admitted.
			waitUntil(t, "the third guest stream, without the guest budgets", func() bool { n, _ := h.engine.streams.Held(); return n == 6 })
			continue
		}
		if r := resetOf(g, 5); r.Code != session.BusyCode || r.Message != session.BusyMessage {
			t.Fatalf("SECURE: a guest past his limit: %+v", r)
		}
		stuckPOST(owner, 7)
		waitUntil(t, "the owner's fourth stream", func() bool { n, _ := h.engine.streams.Held(); return n == 6 })
		closeConn(h, g.cid)
		waitUntil(t, "the guest's budgets released", func() bool {
			h.engine.resMu.Lock()
			defer h.engine.resMu.Unlock()
			return len(h.engine.resources) == 1
		})
	}
}
