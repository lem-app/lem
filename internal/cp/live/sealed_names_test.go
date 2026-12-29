// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"fmt"
	"net/http"
	"slices"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// As a machine would seal it, for all the control plane can tell.
func sealedName(b byte) string {
	return protocol.EncodeBase64URL(bytes.Repeat([]byte{b}, protocol.SealedNameLen))
}

func sealsNames(m *cptest.Machine) {
	m.Proto = []int{wire.Version, wire.VersionSealed, wire.VersionLock, wire.VersionNames}
}

func (w *world) reconnect(t *testing.T) {
	t.Helper()
	w.ctl.Close()
	w.ctl = w.m.Connect(t, w.h)
}

func (w *world) resources(t *testing.T, query string) (wire.ResourceListResponse, []byte) {
	t.Helper()
	r := w.b.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/resources"+query, nil)
	return cptest.Body[wire.ResourceListResponse](t, r, "resource.list.response"), r.Body
}

// A dashboard loaded before there were sealed names refuses the whole list over a member it does
// not know, so only a page that asks is given them.
func TestSealedNamesOnlyForAPageThatAsks(t *testing.T) {
	parallel(t)
	w := setup(t)
	sealsNames(w.m)
	w.reconnect(t)
	if w.m.Negotiated != wire.VersionNames {
		t.Fatalf("negotiated %d", w.m.Negotiated)
	}
	term, app := cptest.Terminal(trm), cptest.App(app1, 5173)
	// Their labels are readable, as an engine with a fault would send them.
	term.Name, app.Name = sealedName(1), sealedName(2)
	bare := cptest.Terminal(trm2)
	w.m.Snapshot(t, w.ctl, 2, term, app, bare)

	asked, _ := w.resources(t, "?names=1")
	if got := asked.Resources; len(got) != 3 || got[0].Name != term.Name || got[1].Name != app.Name || got[2].Name != "" ||
		got[0].Label != "Terminal" || got[1].Label != "App" || got[2].Label != "Terminal" {
		t.Fatalf("asked for the names: %+v", got)
	}
	for _, q := range []string{"", "?names=", "?names=0", "?name=1"} {
		plain, raw := w.resources(t, q)
		if bytes.Contains(raw, []byte(`"name"`)) {
			t.Fatalf("%q gave a name nobody asked for: %s", q, raw)
		}
		if len(plain.Resources) != 3 || plain.Seq != 2 || plain.Resources[1].Upstream == nil || plain.Resources[1].Upstream.Port != 5173 {
			t.Fatalf("%q lost more than the names: %s", q, raw)
		}
	}
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	if r := bob.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/resources?names=1", nil); r.Status != http.StatusNotFound {
		t.Fatalf("another user asks for the names: %d %s", r.Status, r.Body)
	}
}

// What fits the machine's report has more beside it in the page's answer once the machine lost its
// state: every resource recovered, and those that did not come back. The list is still given, without
// the names there is no room for.
func TestSealedNamesFitTheAnswer(t *testing.T) {
	parallel(t)
	w := setup(t)
	sealsNames(w.m)
	w.reconnect(t)
	items := func(from, n int) []wire.InventoryItem {
		out := make([]wire.InventoryItem, n)
		for i := range out {
			out[i] = cptest.Terminal(fmt.Sprintf("trm_01J%023d", from+i))
			out[i].Label, out[i].Name = "Terminal", sealedName(1)
		}
		out[n-1].State = "exited"
		return out
	}
	const n = 930
	w.m.Snapshot(t, w.ctl, 2, items(200, n)...)
	if got, _ := w.resources(t, "?names=1"); len(got.Resources) != n || slices.ContainsFunc(got.Resources, func(it wire.InventoryItem) bool { return it.Name == "" }) {
		t.Fatalf("%d resources that fit: %d listed, or one without its name", n, len(got.Resources))
	}
	w.m.StateID = protocol.EncodeBase64URL(bytes.Repeat([]byte{9}, 16))
	w.reconnect(t)
	w.m.Snapshot(t, w.ctl, 1, items(0, n)...)
	got, raw := w.resources(t, "?names=1")
	unnamed := 0
	for _, it := range got.Resources {
		if it.Name == "" {
			unnamed++
		}
	}
	if len(got.Resources) != n || len(got.Unknown) != 200 || got.Resources[n-1].Name != "" || unnamed == n ||
		len(raw)+133 <= protocol.MaxEnvelopeBytes {
		t.Errorf("%d resources and %d lost: %d without a name, in %d bytes", len(got.Resources), len(got.Unknown), unnamed, len(raw))
	}
}

// An engine from before sealed names is served with none, and one that seals can come back older.
func TestLabelsOfAnEngineThatDoesNotSeal(t *testing.T) {
	parallel(t)
	w := setup(t)
	if got, _ := w.resources(t, "?names=1"); w.m.Negotiated != wire.VersionLock || got.Resources[0].Label != "Terminal" || got.Resources[0].Name != "" {
		t.Fatalf("at %d: %+v", w.m.Negotiated, got.Resources)
	}
	sealsNames(w.m)
	w.reconnect(t)
	it := cptest.Terminal(trm)
	it.Name = sealedName(1)
	w.m.Snapshot(t, w.ctl, 2, it)
	if got, _ := w.resources(t, "?names=1"); got.Resources[0].Label != "Terminal" || got.Resources[0].Name != it.Name {
		t.Fatalf("sealing: %+v", got.Resources)
	}
	w.m.Proto = nil
	w.reconnect(t)
	w.m.Snapshot(t, w.ctl, 3, cptest.Terminal(trm))
	if got, _ := w.resources(t, "?names=1"); got.Resources[0].Label != "Terminal" || got.Resources[0].Name != "" {
		t.Fatalf("older again: %+v", got.Resources)
	}
}

// A name that is not sealed, or sealed on a session too old for one, ends the session unread.
func TestUnsealedNameEndsTheSession(t *testing.T) {
	parallel(t)
	for name, c := range map[string]struct {
		proto int
		name  string
	}{
		"in the clear":     {wire.VersionNames, "build"},
		"another size":     {wire.VersionNames, sealedName(1)[:120]},
		"on an older wire": {wire.VersionLock, sealedName(1)},
	} {
		w := setup(t)
		w.m.Proto = []int{wire.Version, c.proto}
		w.reconnect(t)
		raw, err := wire.EncodeV(wire.ChanControl, c.proto, &wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.m.StateID, Seq: 2,
			Resources: []wire.InventoryItem{cptest.Terminal(trm)}})
		if err != nil {
			t.Fatal(err)
		}
		w.ctl.SendRaw(bytes.Replace(raw, []byte(`"label":"shell"`), []byte(`"label":"Terminal","name":"`+c.name+`"`), 1))
		if code := w.ctl.CloseCode(wait); code != wire.CloseProtocol {
			t.Errorf("%s: close %d", name, code)
		}
		if got, _ := w.resources(t, "?names=1"); got.Seq != 1 || got.Resources[0].Label != "Terminal" {
			t.Errorf("%s: stored %+v", name, got)
		}
	}
}

// The owner's own list names a share by what it was shared as, since what the machine calls it is
// sealed; a guest is given no sealed name anywhere.
func TestSharesOfSealedNames(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, withOwnTabs)
	sealsNames(w.m)
	w.ctl.Close()
	w.ctl = w.m.Connect(t, w.h)
	named := true
	send := func(grants ...wire.ShareItem) {
		t.Helper()
		w.seq++
		var items []wire.InventoryItem
		for i, id := range []string{trm, trm2} {
			it := cptest.Terminal(id)
			if it.Label = "Terminal"; named {
				it.Name = sealedName(byte(i + 1))
			}
			items = append(items, it)
		}
		w.m.SnapshotV2(t, w.ctl, w.seq, grants, nil, items...)
	}
	send()
	r := w.inviteNamed(trm, "terminal.viewer", "Demo")
	if r.Status != http.StatusCreated {
		t.Fatalf("invite: %d %s", r.Status, r.Body)
	}
	c := cptest.Body[wire.ShareCreateResponse](t, r, "share.create.response")
	if c.Share.ResourceLabel != "Demo" {
		t.Fatalf("the owner's answer names it %q", c.Share.ResourceLabel)
	}
	if r := invitation(w.bob, "accept", c.Token, ""); r.Status != http.StatusOK {
		t.Fatalf("accept: %d %s", r.Status, r.Body)
	}
	if r, _ = w.confirm(w.alice, c.Share.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("confirm: %d %s", r.Status, r.Body)
	}
	act := cptest.Body[wire.ShareResponse](t, r, "share.response").Share
	send(item(act))
	own := func(when, want string) {
		t.Helper()
		s := cptest.Body[wire.ShareListResponse](t, w.alice.Do(http.MethodGet, "/v1/shares", nil), "share.list.response").Shares
		if i := slices.IndexFunc(s, func(s wire.ShareView) bool { return s.ID == c.Share.ID }); i < 0 || s[i].ResourceLabel != want {
			t.Fatalf("the owner's list, %s: %+v, want %q", when, s, want)
		}
	}
	own("the name sealed", "Demo")
	named = false
	send(item(act))
	own("an item its machine sealed no name for", "Demo")
	named = true
	send(item(act))
	// A dashboard that names none, as every one before sealed names: the constant, never the bytes.
	r = w.inviteNamed(trm2, "terminal.viewer", nil)
	if s := w.stored(cptest.Body[wire.ShareCreateResponse](t, r, "share.create.response").Share.ID); s.SharedName != "Terminal" {
		t.Fatalf("shared with no name as %q", s.SharedName)
	}

	tab := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm, c.Share.ID, ""))
	for what, r := range map[string]*cptest.Response{
		"shared with them":     w.bob.Do(http.MethodGet, "/v1/shared", nil),
		"their own tab":        tab.do(http.MethodGet, "/__lem/tab/me", nil, nil),
		"the machine's list":   w.bob.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/resources?names=1", nil),
		"the owner's own list": w.bob.Do(http.MethodGet, "/v1/shares", nil),
	} {
		if slices.ContainsFunc([]string{sealedName(1), sealedName(2)}, func(n string) bool { return bytes.Contains(r.Body, []byte(n)) }) {
			t.Errorf("%s: a guest is given a sealed name: %s", what, r.Body)
		}
	}

	// Once it ended the share has no name, and the constant is not given as one: the page says what
	// kind of thing it was.
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+c.Share.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	own("the share ended", "")
}

// A machine sends its names before the key they open with, and waits for no answer in between: whoever
// has the key finds those names in the list, never the ones from before.
func TestNamesAreStoredBeforeTheirKeyIsPassedOn(t *testing.T) {
	parallel(t)
	w := setup(t)
	sealsNames(w.m)
	w.reconnect(t)
	sig := w.b.Signal()
	for i := byte(1); i <= 10; i++ {
		w.b.Do(http.MethodPost, "/v1/secrets", cptest.SecretBody(w.m.ID, fmt.Sprintf("s-%d", i)))
		req := cptest.Expect[wire.SecretRequestMsg](t, w.ctl, wait)
		term := cptest.Terminal(trm)
		term.Name = sealedName(i)
		w.ctl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.m.StateID, Seq: 2, Resources: []wire.InventoryItem{term}})
		w.ctl.Send(&wire.SecretResult{Envelope: cptest.Env(), RequestID: req.ID, Sealed: cptest.RandomB64(protocol.SecretSealedLen),
			Epoch: uint32(i), Sig: cptest.RandomB64(64)})
		cptest.Expect[wire.BrowserSecretResult](t, sig, wait)
		if got, _ := w.resources(t, "?names=1"); len(got.Resources) != 1 || got.Resources[0].Name != term.Name {
			t.Fatalf("with key %d the list has %+v", i, got.Resources)
		}
		cptest.Expect[wire.InventoryAck](t, w.ctl, wait)
	}
}
