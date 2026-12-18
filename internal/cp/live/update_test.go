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

func updateWorld(t *testing.T, cpVersion string, proto []int, opts ...func(*cptest.Setup)) *world {
	t.Helper()
	opts = append([]func(*cptest.Setup){cptest.WithFastTiming, cptest.WithSharing,
		func(s *cptest.Setup) { s.Server.Version = cpVersion }}, opts...)
	h := cptest.New(t, opts...)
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

// A deploy's engine_release is the one version asked for, in place of the build's own: a
// control plane built from source offers it, and a release build offers it over its own.
func TestMachineUpdateEngineRelease(t *testing.T) {
	parallel(t)
	for _, cp := range []string{"dev", "0.2.2"} {
		w := updateWorld(t, cp, allProto, func(s *cptest.Setup) { s.Config.EngineRelease = "v0.2.3" })
		if r := postOp(w.b, w.m.ID, updateDoc("uk-o"+cp, w.m.ID, "0.2.2")); r.Status != http.StatusBadRequest {
			t.Errorf("%s, engine_release v0.2.3: 0.2.2 asked for: %d %s", cp, r.Status, r.Body)
		}
		w.ctl.Quiet(200 * time.Millisecond)
		if r := postOp(w.b, w.m.ID, updateDoc("uk-s"+cp, w.m.ID, "0.2.3")); r.Status != http.StatusAccepted {
			t.Fatalf("%s, engine_release v0.2.3: %d %s", cp, r.Status, r.Body)
		}
		req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
		if raw, _ := protocol.DecodeBase64URL(req.Request); !bytes.Contains(raw, []byte(`"version":"0.2.3"`)) {
			t.Fatalf("%s: relayed %q", cp, raw)
		}
	}
}

// A request that never reached the machine does not use up its allowance: a machine offline
// for a while can still be updated as soon as it is back.
func TestMachineUpdateOfflineNotCounted(t *testing.T) {
	parallel(t)
	w := updateWorld(t, "0.2.2", allProto)
	w.ctl.Close()
	eventually(t, "offline", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })
	for i := 0; i <= live.UpdatesPerMachine; i++ {
		if r := postOp(w.b, w.m.ID, updateDoc("uk-off", w.m.ID, "0.2.2")); r.Error() != "unavailable" {
			t.Fatalf("offline request %d: %d %s", i, r.Status, r.Body)
		}
	}
	ctl := w.m.Connect(t, w.h)
	defer ctl.Close()
	eventually(t, "online", func() bool { return w.h.Core.Hub.Online(w.m.ID) })
	for i := 0; i < live.UpdatesPerMachine; i++ {
		if r := postOp(w.b, w.m.ID, updateDoc("uk-on", w.m.ID, "0.2.2")); r.Status != http.StatusAccepted {
			t.Fatalf("back online, request %d: %d %s", i, r.Status, r.Body)
		}
		cptest.Expect[wire.OperationRequestMsg](t, ctl, wait)
	}
	if r := postOp(w.b, w.m.ID, updateDoc("uk-on", w.m.ID, "0.2.2")); r.Error() != "rate_limited" {
		t.Errorf("past %d relayed: %d %s", live.UpdatesPerMachine, r.Status, r.Body)
	}
}
