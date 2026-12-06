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

package live_test

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// App discovery (ADR-0004 §4.4), the control plane's side: app.discover
// is an owner operation like any other, sent only on a session at control
// version 3, and its sealed answer is relayed as bytes, on its own result
// only.

func discoverDoc(t *testing.T, key, machineID string) []byte {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return []byte(`{"key":"` + key + `","kind":"app.discover","target":{"kind":"machine","id":"` + machineID +
		`"},"args":{"reply_key":"` + protocol.EncodeBase64URL(k.PublicKey().Bytes()) + `"}}`)
}

// discoverWorld is Alice's machine with sharing on, its engine at the
// given protos.
func discoverWorld(t *testing.T, proto []int) *world {
	t.Helper()
	h := cptest.New(t, cptest.WithFastTiming, cptest.WithSharing)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, b, h.NewEngine("192.0.2.10"))
	m.Proto = proto
	ctl := m.Connect(t, h)
	if m.Negotiated >= wire.VersionSharing {
		m.SnapshotV2(t, ctl, 1, nil, nil, cptest.Terminal(trm))
	} else {
		m.Snapshot(t, ctl, 1, cptest.Terminal(trm))
	}
	return &world{h: h, b: b, m: m, ctl: ctl}
}

func postOp(b *cptest.Browser, machineID string, doc []byte) *cptest.Response {
	return b.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": machineID, "request": protocol.EncodeBase64URL(doc)})
}

// The owner's app.discover reaches an engine at version 3 with its bytes
// unchanged and a permit for app.discover on the machine; the sealed
// answer comes back to the requester as sent.
func TestAppDiscoverRelay(t *testing.T) {
	w := discoverWorld(t, []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery})
	if w.m.Negotiated != wire.VersionDiscovery {
		t.Fatalf("negotiated %d", w.m.Negotiated)
	}
	sig := w.b.Signal()
	doc := discoverDoc(t, "dk-1", w.m.ID)
	if r := postOp(w.b, w.m.ID, doc); r.Status != http.StatusAccepted {
		t.Fatalf("app.discover: %d %s", r.Status, r.Body)
	}
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	raw, _ := protocol.DecodeBase64URL(req.Request)
	parts := strings.Split(req.Permit, ".")
	payload, _ := protocol.DecodeBase64URL(parts[1])
	if !bytes.Equal(raw, doc) || !bytes.Contains(payload, []byte(`"act":"app.discover"`)) || !bytes.Contains(payload, []byte(w.m.ID)) {
		t.Fatalf("request %q, permit %s", raw, payload)
	}
	sealed := protocol.EncodeBase64URL(append([]byte{4}, bytes.Repeat([]byte{7}, 200)...))
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, Key: "dk-1", State: "succeeded", Sealed: sealed})
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.Key != "dk-1" || r.Sealed != sealed || r.State != "succeeded" {
		t.Fatalf("result %+v", r)
	}
}

// SECURE: sealed is relayed on app.discover's result only: an engine that
// puts one on another operation's result has it dropped.
func TestSealedOnlyOnAppDiscover(t *testing.T) {
	w := discoverWorld(t, []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery})
	sig := w.b.Signal()
	doc := []byte(`{"key":"op-1","kind":"terminal.create","target":{"kind":"machine","id":"` + w.m.ID + `"},"args":{"label":"b","cols":80,"rows":24}}`)
	if r := postOp(w.b, w.m.ID, doc); r.Status != http.StatusAccepted {
		t.Fatalf("terminal.create: %d %s", r.Status, r.Body)
	}
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	sealed := protocol.EncodeBase64URL(append([]byte{4}, bytes.Repeat([]byte{7}, 200)...))
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, Key: "op-1", State: "running", Sealed: sealed})
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.Key != "op-1" || r.Sealed != "" {
		t.Fatalf("SECURE: sealed relayed on terminal.create: %+v", r)
	}
}

// SECURE: an engine whose session is below version 3 (an older engine, or
// sharing off, which holds the session at 1) is never sent app.discover:
// engine_outdated, nothing reaches it. Another user is not_found exactly
// as for an unknown machine, and a target other than the machine is
// refused before anything is sent.
func TestSECUREAppDiscoverRefusals(t *testing.T) {
	for name, proto := range map[string][]int{"v2 engine": {wire.Version, wire.VersionSharing}, "v1 engine": nil} {
		w := discoverWorld(t, proto)
		if r := postOp(w.b, w.m.ID, discoverDoc(t, "dk-1", w.m.ID)); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
			t.Errorf("SECURE: %s: %d %s", name, r.Status, r.Body)
		}
		w.ctl.Quiet(200 * time.Millisecond)
	}
	off := setup(t) // sharing off: the session stays at 1 whatever the engine speaks
	if r := postOp(off.b, off.m.ID, discoverDoc(t, "dk-1", off.m.ID)); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
		t.Errorf("SECURE: sharing off: %d %s", r.Status, r.Body)
	}

	w := discoverWorld(t, []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery})
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	theirs := postOp(bob, w.m.ID, discoverDoc(t, "dk-2", w.m.ID))
	missing := postOp(bob, noMachine, discoverDoc(t, "dk-3", noMachine))
	if theirs.Status != http.StatusNotFound || !bytes.Equal(theirs.Body, missing.Body) {
		t.Errorf("SECURE: another user's app.discover: %d %s", theirs.Status, theirs.Body)
	}
	other := discoverDoc(t, "dk-4", "m_01NOSUCHMACHINE0000000001")
	if r := postOp(w.b, w.m.ID, other); r.Status < 400 {
		t.Errorf("SECURE: app.discover for another machine's id sent: %d", r.Status)
	}
	trmDoc := bytes.Replace(discoverDoc(t, "dk-5", w.m.ID), []byte(`{"kind":"machine","id":"`+w.m.ID+`"}`), []byte(`{"kind":"terminal","id":"`+trm+`"}`), 1)
	if r := postOp(w.b, w.m.ID, trmDoc); r.Status < 400 {
		t.Errorf("SECURE: app.discover on a terminal sent: %d", r.Status)
	}
	w.ctl.Quiet(300 * time.Millisecond)
}

// SECURE: a guest holding an active share on the machine (the strongest
// role, terminal.typist) is refused app.discover with the uniform
// not_found, as for a machine that does not exist, and nothing reaches the
// engine. The engine refuses it too (resources.TestSECUREAppDiscoverRefused).
func TestSECUREAppDiscoverGuestWithShare(t *testing.T) {
	h := cptest.New(t, cptest.WithFastTiming, cptest.WithSharing)
	w := &sworld{t: t, h: h, alice: h.NewBrowser(), bob: h.NewBrowser()}
	w.alice.Login("idp", cptest.Alice.Subject)
	w.bob.Login("idp", cptest.Bob.Subject)
	_, _, w.aliceID = w.alice.Me()
	_, _, w.bobID = w.bob.Me()
	w.m = cptest.EnrollMachine(t, w.alice, h.NewEngine("192.0.2.10")).Discovery()
	w.ctl = w.m.Connect(t, h)
	if w.m.Negotiated != wire.VersionDiscovery {
		t.Fatalf("negotiated %d", w.m.Negotiated)
	}
	w.snap()
	s := w.share(trm, "terminal.typist")
	theirs := postOp(w.bob, w.m.ID, discoverDoc(t, "dk-g1", w.m.ID))
	missing := postOp(w.bob, noMachine, discoverDoc(t, "dk-g2", noMachine))
	if theirs.Status != http.StatusNotFound || !bytes.Equal(theirs.Body, missing.Body) {
		t.Errorf("SECURE: a guest with share %s: app.discover %d %s", s.ID, theirs.Status, theirs.Body)
	}
	w.ctl.Quiet(300 * time.Millisecond) // nothing reached the engine
	// The control: the owner's reaches it.
	if r := postOp(w.alice, w.m.ID, discoverDoc(t, "dk-g3", w.m.ID)); r.Status != http.StatusAccepted {
		t.Errorf("the owner's app.discover: %d %s", r.Status, r.Body)
	}
}
