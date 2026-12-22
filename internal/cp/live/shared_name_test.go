// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (w *sworld) inviteNamed(resource, role string, name any) *cptest.Response {
	body := map[string]any{"machine_id": w.m.ID, "resource": resource, "role": role}
	if name != nil {
		body["shared_name"] = name
	}
	return w.alice.Do(http.MethodPost, "/v1/shares", body)
}

func (w *sworld) guestList() []wire.ShareView {
	w.t.Helper()
	return cptest.Body[wire.SharedListResponse](w.t, w.bob.Do(http.MethodGet, "/v1/shared", nil), "shared.list.response").Shares
}

// Everything a guest is answered, from the link's preview to the resource in its own tab: the name
// the owner shared it under, and never the owner's own names, not the ones they had nor later ones.
func TestGuestsSeeTheSharesOwnName(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionRestart, false, withPreviewDashboard(t), withOwnTabs)
	const alias, label, later, name = "secret-host", "secret-label", "secret-later", "Demo “one”"
	named := func(l string) {
		app := cptest.App(app1, 5173)
		app.Label = l
		w.apps = []wire.InventoryItem{app}
	}
	named(label)
	w.snap()
	if r := w.alice.Do(http.MethodPost, "/v1/machines/"+w.m.ID+"/rename", map[string]string{"alias": alias}); r.Status != http.StatusNoContent {
		t.Fatalf("rename the machine: %d %s", r.Status, r.Body)
	}
	clean := func(what string, r *cptest.Response) {
		t.Helper()
		if r.Status != http.StatusOK || strings.Contains(string(r.Body), "secret-") {
			t.Fatalf("%s: %d %s", what, r.Status, r.Body)
		}
	}
	r := w.inviteNamed(app1, use, name)
	if r.Status != http.StatusCreated {
		t.Fatalf("invite: %d %s", r.Status, r.Body)
	}
	c := cptest.Body[wire.ShareCreateResponse](t, r, "share.create.response")
	id := c.Share.ID
	pv := preview(w, id, "198.51.100.40")
	clean("the link's preview", pv)
	if got := previewTitle(t, pv); !strings.HasPrefix(got, "Alice is sharing Demo ") {
		t.Fatalf("the link's preview %q", got)
	}
	guest := func(what string, r *cptest.Response) {
		t.Helper()
		clean(what, r)
		if s := cptest.Body[wire.ShareResponse](t, r, "share.response").Share; s.ResourceLabel != name || s.MachineAlias != "" {
			t.Fatalf("%s: %+v", what, s)
		}
	}
	guest("lookup", invitation(w.bob, "lookup", c.Token, ""))
	guest("accept", invitation(w.bob, "accept", c.Token, ""))
	r, _ = w.confirm(w.alice, id, succeeded)
	if r.Status != http.StatusOK {
		t.Fatalf("confirm: %d %s", r.Status, r.Body)
	}
	act := cptest.Body[wire.ShareResponse](t, r, "share.response").Share
	// The owner goes on seeing their own names.
	if act.ResourceLabel != label || act.MachineAlias != alias {
		t.Fatalf("the owner's view %+v", act)
	}
	named(later)
	w.snap(item(act))
	if s := w.guestList(); len(s) != 1 || s[0].ResourceLabel != name || s[0].MachineAlias != "" || s[0].Upstream == nil {
		t.Fatalf("Shared with me after a rename: %+v", s)
	}
	clean("Shared with me", w.bob.Do(http.MethodGet, "/v1/shared", nil))
	me := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, app1, id, "")).do(http.MethodGet, "/__lem/tab/me", nil, nil)
	clean("the guest's own tab", me)
	if m := cptest.Body[wire.TabMeResponse](t, me, "tab.me.response"); m.ResourceLabel != name || m.MachineAlias != "" {
		t.Fatalf("the guest's own tab %+v", m)
	}
	om := cptest.Body[wire.TabMeResponse](t, land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, app1, "", "")).
		do(http.MethodGet, "/__lem/tab/me", nil, nil), "tab.me.response")
	if om.ResourceLabel != later || om.MachineAlias != alias {
		t.Fatalf("the owner's own tab %+v", om)
	}

	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+id+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	if s := w.guestList(); len(s) != 1 || s[0].State != "revoked" || s[0].ResourceLabel != "" || s[0].MachineAlias != "" {
		t.Fatalf("Shared with me once ended: %+v", s)
	}
	var kept int
	if err := w.h.Core.DB.SQL().QueryRow(`SELECT count(*) FROM shares WHERE shared_name IS NOT NULL`).Scan(&kept); err != nil || kept != 0 {
		t.Fatalf("%d ended shares keep their name %v", kept, err)
	}
}

func TestSharedNameGivenOrTheLabel(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	// As every dashboard before this one sends it.
	r := w.inviteNamed(trm, "terminal.viewer", nil)
	if r.Status != http.StatusCreated {
		t.Fatalf("no name: %d %s", r.Status, r.Body)
	}
	if s := w.stored(cptest.Body[wire.ShareCreateResponse](t, r, "share.create.response").Share.ID); s.SharedName != "shell" {
		t.Fatalf("shared with no name as %q", s.SharedName)
	}
	for _, bad := range []any{"", "   ", "a#b", "a\nb", "a\u202eb", strings.Repeat("x", 65), 7} {
		if r := w.inviteNamed(trm2, "terminal.viewer", bad); r.Status != http.StatusBadRequest || r.Error() != "bad_request" {
			t.Errorf("the name %q: %d %s", bad, r.Status, r.Body)
		}
	}
	if r := w.inviteNamed(trm2, "terminal.viewer", strings.Repeat("é", 32)); r.Status != http.StatusCreated {
		t.Fatalf("64 bytes of name: %d %s", r.Status, r.Body)
	}
}
