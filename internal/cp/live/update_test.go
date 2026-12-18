// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func updateDoc(key, machineID, version string) []byte {
	return []byte(`{"key":"` + key + `","kind":"machine.update","target":{"kind":"machine","id":"` + machineID +
		`"},"args":{"version":"` + version + `"}}`)
}

func updateWorld(t *testing.T, cpVersion string, proto []int) *world {
	t.Helper()
	h := cptest.New(t, cptest.WithFastTiming, cptest.WithSharing, func(s *cptest.Setup) { s.Server.Version = cpVersion })
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, b, h.NewEngine("192.0.2.10"))
	m.Proto = proto
	ctl := m.Connect(t, h)
	m.SnapshotV2(t, ctl, 1, nil, nil, cptest.Terminal(trm))
	return &world{h: h, b: b, m: m, ctl: ctl}
}

var allProto = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing, wire.VersionRestart, wire.VersionUpdate}

func TestMachineUpdateRelay(t *testing.T) {
	parallel(t)
	w := updateWorld(t, "0.2.2", allProto)
	if w.m.Negotiated != wire.VersionUpdate {
		t.Fatalf("negotiated %d", w.m.Negotiated)
	}
	sig := w.b.Signal()
	doc := updateDoc("uk-1", w.m.ID, "0.2.2")
	if r := postOp(w.b, w.m.ID, doc); r.Status != http.StatusAccepted {
		t.Fatalf("machine.update: %d %s", r.Status, r.Body)
	}
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	raw, _ := protocol.DecodeBase64URL(req.Request)
	payload, _ := protocol.DecodeBase64URL(strings.Split(req.Permit, ".")[1])
	if !bytes.Equal(raw, doc) || !bytes.Contains(payload, []byte(`"act":"machine.update"`)) {
		t.Fatalf("request %q, permit %s", raw, payload)
	}
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, Key: "uk-1", State: "succeeded"})
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.Key != "uk-1" || r.State != "succeeded" {
		t.Fatalf("result %+v", r)
	}
}

// The control plane asks for its own release and no other version, only the owner asks, an
// engine that does not speak version 6 is never sent one, and a machine is not asked often.
func TestMachineUpdateRefusals(t *testing.T) {
	parallel(t)
	w := updateWorld(t, "0.2.2", allProto)
	for _, v := range []string{"0.2.3", "0.2.1", "0.2.2-rc.1"} {
		if r := postOp(w.b, w.m.ID, updateDoc("uk-v"+v, w.m.ID, v)); r.Status != http.StatusBadRequest {
			t.Errorf("version %s, the control plane runs 0.2.2: %d %s", v, r.Status, r.Body)
		}
	}
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	theirs := postOp(bob, w.m.ID, updateDoc("uk-b", w.m.ID, "0.2.2"))
	missing := postOp(bob, noMachine, updateDoc("uk-c", noMachine, "0.2.2"))
	if theirs.Status != http.StatusNotFound || !bytes.Equal(theirs.Body, missing.Body) {
		t.Errorf("another user's machine.update: %d %s", theirs.Status, theirs.Body)
	}
	trmDoc := []byte(`{"key":"uk-t","kind":"machine.update","target":{"kind":"terminal","id":"` + trm + `"},"args":{"version":"0.2.2"}}`)
	if r := postOp(w.b, w.m.ID, trmDoc); r.Status < 400 {
		t.Errorf("machine.update on a terminal sent: %d", r.Status)
	}
	w.ctl.Quiet(300 * time.Millisecond) // none of these reached the engine

	for i := 0; i < live.UpdatesPerMachine; i++ {
		if r := postOp(w.b, w.m.ID, updateDoc("uk-r", w.m.ID, "0.2.2")); r.Status != http.StatusAccepted {
			t.Fatalf("request %d: %d %s", i, r.Status, r.Body)
		}
		cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	}
	if r := postOp(w.b, w.m.ID, updateDoc("uk-r", w.m.ID, "0.2.2")); r.Status != http.StatusTooManyRequests || r.Error() != "rate_limited" {
		t.Errorf("past %d a machine: %d %s", live.UpdatesPerMachine, r.Status, r.Body)
	}

	old := updateWorld(t, "0.2.2", allProto[:5])
	if r := postOp(old.b, old.m.ID, updateDoc("uk-o", old.m.ID, "0.2.2")); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
		t.Errorf("v5 engine: %d %s", r.Status, r.Body)
	}
	for _, cp := range []string{"dev", "0.2.2-rc.1"} {
		w := updateWorld(t, cp, allProto)
		if r := postOp(w.b, w.m.ID, updateDoc("uk-d", w.m.ID, "0.2.2")); r.Status != http.StatusBadRequest {
			t.Errorf("a control plane at %s, which names no release: %d %s", cp, r.Status, r.Body)
		}
	}
}
