// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The page's proof reaches the machine as the page sent it, and the page is told nothing of the
// machine's key: it holds its own.
func TestAnswerCarriesTheDeviceProof(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	resp := w.b.Connections(w.m.ID, trm, "auto")
	if bytes.Contains(resp.Body, []byte("host_key")) || bytes.Contains(resp.Body, []byte(protocol.EncodeBase64URL(w.m.A.Pub))) {
		t.Fatalf("the create response names the machine's key: %s", resp.Body)
	}
	cr := cptest.Body[wire.ConnectionCreateResponse](t, resp, "connection.create.response")
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait)
	// The roster's entries pass each way as text, untouched: the two ends check them, and an
	// entry reworded on the way would no longer be the one that was signed.
	entry := func(seq int) string {
		return fmt.Sprintf(`{"root":"r","seq":%d,  "by":"spaced as its signer wrote it"}`, seq)
	}
	w.ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cr.CID, SDP: "v=0\r\n", HP: protocol.EncodeBase64URL(make([]byte, 64)),
		RC: []string{entry(0), entry(1)}})
	offer := cptest.Expect[wire.ConnectionOffer](t, sig, wait)
	if !slices.Equal(offer.RC, []string{entry(0), entry(1)}) {
		t.Fatalf("the page got the roster %q", offer.RC)
	}
	sent := cptest.Answer(cr.CID)
	sent.RC = []string{entry(2)}
	sent.DG = strings.Repeat("A", 240)
	sig.Send(sent)
	got := cptest.Expect[wire.ConnectionAnswer](t, w.ctl, wait)
	if got.DG != sent.DG {
		t.Fatalf("the machine got the delegation %q", got.DG)
	}
	if !slices.Equal(got.RC, sent.RC) {
		t.Fatalf("the machine got the entries %q", got.RC)
	}
	if got.DK != sent.DK || got.DP != sent.DP || got.RS == nil || *got.RS != sent.RS || got.RH != sent.RH || got.SDP != sent.SDP {
		t.Fatalf("the machine got %+v, the page sent %+v", got, sent)
	}
	// An answer without a proof is not a message a page can send.
	sig.SendRaw([]byte(`{"v":1,"type":"connection.answer","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","cid":"` + cr.CID + `","sdp":"v=0\r\n"}`))
	if code := sig.CloseCode(wait); code == 0 {
		t.Fatal("an answer with no proof was taken")
	}
}

// An engine from before the proof cannot be given one, and opens nothing without it: the page
// is told to update the machine instead of being handed a permit that cannot work.
func TestConnectionNeedsAnEngineThatTakesTheProof(t *testing.T) {
	parallel(t)
	h := cptest.New(t, cptest.WithFastTiming)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, b, h.NewEngine("192.0.2.10")).AgentView()
	ctl := m.Connect(t, h)
	if m.Negotiated != wire.VersionAgentView {
		t.Fatalf("negotiated %d", m.Negotiated)
	}
	m.Snapshot(t, ctl, 1, cptest.Terminal(trm))
	if r := b.Connections(m.ID, trm, "auto"); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
		t.Fatalf("a connection to an engine below the proof's version: %d %s", r.Status, r.Body)
	}
}

// The account's stored roster goes with each connection request, as stored: the machine then
// holds a removal before it judges the removed browser's proof.
func TestRequestCarriesTheStoredRoster(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	open := func() wire.ConnectionRequest {
		cr := cptest.Body[wire.ConnectionCreateResponse](t, w.b.Connections(w.m.ID, trm, "auto"), "connection.create.response")
		sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
		return *cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait)
	}
	if req := open(); req.RC != nil {
		t.Fatalf("nothing stored, yet the request carries %q", req.RC)
	}
	stored := cptest.NewRoster(t).Texts(2)
	// Kept and sent as the browser wrote it, spacing and all.
	stored[1] = strings.Replace(stored[1], `"seq":1,`, `"seq": 1,`, 1)
	if r := w.b.Do(http.MethodPut, "/v1/roster", map[string]any{"version": 0, "entries": stored}); r.Status != http.StatusOK {
		t.Fatalf("store: %d %s", r.Status, r.Body)
	}
	if req := open(); !slices.Equal(req.RC, stored) {
		t.Fatalf("the request carries %q", req.RC)
	}
}

// A browser's ask that its roster reach a machine sends the machine the chain as stored, and only
// for the asking user's own machine; the machine's signed head goes, as it sent it, to its owner's
// dashboards and into GET /v1/roster, and to nobody else.
func TestRosterDeliveredAndAcknowledged(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bobSig := bob.Signal()
	mine, theirs := cptest.NewRoster(t).Texts(2), cptest.NewRoster(t).Texts(1)
	for b, e := range map[*cptest.Browser][]string{w.b: mine, bob: theirs} {
		if r := b.Do(http.MethodPut, "/v1/roster", map[string]any{"version": 0, "entries": e}); r.Status != http.StatusOK {
			t.Fatalf("store: %d %s", r.Status, r.Body)
		}
	}
	// Bob asks for Alice's machine: nothing is sent. Alice's ask, after it, is the first delivery.
	bobSig.Send(&wire.BrowserRosterDeliver{Envelope: cptest.Env(), MachineID: w.m.ID})
	sig.Send(&wire.BrowserRosterDeliver{Envelope: cptest.Env(), MachineID: w.m.ID})
	if got := cptest.Expect[wire.RosterDeliver](t, w.ctl, wait); !slices.Equal(got.RC, mine) {
		t.Fatalf("the machine got %q", got.RC)
	}
	ack := &wire.RosterAck{Envelope: cptest.Env(), RS: 1, RH: protocol.EncodeBase64URL(make([]byte, 32)), KV: 1,
		Sig: protocol.EncodeBase64URL(make([]byte, 64))}
	w.ctl.Send(ack)
	got := cptest.Expect[wire.BrowserRosterAck](t, sig, wait)
	if got.MachineID != w.m.ID || got.RS != ack.RS || got.RH != ack.RH || got.KV != ack.KV || got.Sig != ack.Sig {
		t.Fatalf("the page got %+v", got)
	}
	for deadline := time.Now().Add(200 * time.Millisecond); time.Now().Before(deadline); {
		if v, ok := bobSig.Recv(time.Until(deadline)).(*wire.BrowserRosterAck); ok {
			t.Fatalf("another account's page got %+v", v)
		}
	}
	stored := cptest.Body[wire.RosterResponse](t, w.b.Do(http.MethodGet, "/v1/roster", nil), "roster.response")
	if len(stored.Acks) != 1 || stored.Acks[0].MachineID != w.m.ID || stored.Acks[0].Sig != ack.Sig {
		t.Fatalf("stored acks %+v", stored.Acks)
	}
	if r := cptest.Body[wire.RosterResponse](t, bob.Do(http.MethodGet, "/v1/roster", nil), "roster.response"); len(r.Acks) != 0 {
		t.Fatalf("another account reads %+v", r.Acks)
	}
}
