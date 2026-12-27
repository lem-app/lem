// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"net/http"
	"os"
	"path/filepath"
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

func postOp(b *cptest.Browser, machineID, key string, doc []byte) *cptest.Response {
	return b.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": machineID, "key": key, "request": protocol.EncodeBase64URL(doc)})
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

// The engine of the last stable release: it reads operations in the clear and cannot open a
// sealed one, so the one thing it is sent is the update to an engine that can.
var stableProto = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing, wire.VersionRestart,
	wire.VersionUpdate, wire.VersionAgentView}

func TestMachineUpdateRelay(t *testing.T) {
	parallel(t)
	w := updateWorld(t, "0.2.2", stableProto)
	if w.m.Negotiated != wire.VersionAgentView {
		t.Fatalf("negotiated %d", w.m.Negotiated)
	}
	sig := w.b.Signal()
	doc := updateDoc("uk-1", w.m.ID, "0.2.2")
	if r := postOp(w.b, w.m.ID, "uk-1", doc); r.Status != http.StatusAccepted {
		t.Fatalf("machine.update: %d %s", r.Status, r.Body)
	}
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	raw, _ := protocol.DecodeBase64URL(req.Request)
	payload, _ := protocol.DecodeBase64URL(strings.Split(req.Permit, ".")[1])
	if !bytes.Equal(raw, doc) || !bytes.Contains(payload, []byte(`"act":"machine.update"`)) {
		t.Fatalf("request %q, permit %s", raw, payload)
	}
	// The engine reports progress, then the end; each reaches the page in the clear, and a
	// result under another key reaches nobody.
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, Key: "uk-other", State: "succeeded"})
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, Key: "uk-1", OpID: "op_01JDX5Q0Z8K3M4N5P6R7S8T9A0", State: "running"})
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.Key != "uk-1" || r.State != "running" || r.Sealed != "" {
		t.Fatalf("progress %+v", r)
	}
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, Key: "uk-1", State: "succeeded"})
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.Key != "uk-1" || r.State != "succeeded" {
		t.Fatalf("result %+v", r)
	}
	// Ended: the route is gone.
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, Key: "uk-1", State: "failed"})
	sig.Quiet(300 * time.Millisecond)
}

// Below the sealed version the control plane relays a clear update and nothing else: any other
// operation, or sealed bytes it cannot check, is told the engine is outdated, so a page never
// holds a permit for something the control plane did not read.
func TestOldEngineGetsOnlyTheUpdate(t *testing.T) {
	parallel(t)
	w := updateWorld(t, "0.2.2", stableProto)
	stop := []byte(`{"key":"uk-x","kind":"terminal.stop","target":{"kind":"terminal","id":"` + trm + `"},"args":{}}`)
	create := []byte(`{"key":"uk-c","kind":"terminal.create","target":{"kind":"machine","id":"` + w.m.ID + `"},"args":{"label":"x","cols":80,"rows":24}}`)
	for name, r := range map[string]*cptest.Response{
		"terminal.stop":   postOp(w.b, w.m.ID, "uk-x", stop),
		"terminal.create": postOp(w.b, w.m.ID, "uk-c", create),
		"sealed bytes":    w.b.Do(http.MethodPost, "/v1/operations", cptest.OpBody(w.m.ID, "uk-s")),
	} {
		if r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
			t.Errorf("%s to an engine at 7: %d %s", name, r.Status, r.Body)
		}
	}
	// The key the page names is the one in the document: the result routes by it.
	if r := postOp(w.b, w.m.ID, "uk-other", updateDoc("uk-k", w.m.ID, "0.2.2")); r.Status != http.StatusBadRequest {
		t.Errorf("a key other than the document's: %d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(300 * time.Millisecond) // none of these reached the engine
}

// At the sealed version a clear document is not relayed, not even an update: the engine there
// takes only what it can open.
func TestSealedEngineRefusesTheClearUpdate(t *testing.T) {
	parallel(t)
	// A control plane whose release the update names, so only the version gate refuses it.
	w := updateWorld(t, "0.2.2", nil)
	if r := postOp(w.b, w.m.ID, "uk-1", updateDoc("uk-1", w.m.ID, "0.2.2")); r.Status != http.StatusBadRequest {
		t.Fatalf("a clear update to an engine at %d: %d %s", w.m.Negotiated, r.Status, r.Body)
	}
	w.ctl.Quiet(200 * time.Millisecond)
}

// The control plane asks for its own release and no other version, only the owner asks, an
// engine that does not speak version 6 is never sent one, and a machine is not asked often.
func TestMachineUpdateRefusals(t *testing.T) {
	parallel(t)
	w := updateWorld(t, "0.2.2", stableProto)
	for _, v := range []string{"0.2.3", "0.2.1", "0.2.2-rc.1"} {
		if r := postOp(w.b, w.m.ID, "uk-v"+v, updateDoc("uk-v"+v, w.m.ID, v)); r.Status != http.StatusBadRequest {
			t.Errorf("version %s, the control plane runs 0.2.2: %d %s", v, r.Status, r.Body)
		}
	}
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	theirs := postOp(bob, w.m.ID, "uk-b", updateDoc("uk-b", w.m.ID, "0.2.2"))
	missing := postOp(bob, noMachine, "uk-c", updateDoc("uk-c", noMachine, "0.2.2"))
	if theirs.Status != http.StatusNotFound || !bytes.Equal(theirs.Body, missing.Body) {
		t.Errorf("another user's machine.update: %d %s", theirs.Status, theirs.Body)
	}
	trmDoc := []byte(`{"key":"uk-t","kind":"machine.update","target":{"kind":"terminal","id":"` + trm + `"},"args":{"version":"0.2.2"}}`)
	if r := postOp(w.b, w.m.ID, "uk-t", trmDoc); r.Status < 400 {
		t.Errorf("machine.update on a terminal sent: %d", r.Status)
	}
	w.ctl.Quiet(300 * time.Millisecond) // none of these reached the engine

	for i := 0; i < live.UpdatesPerMachine; i++ {
		if r := postOp(w.b, w.m.ID, "uk-r", updateDoc("uk-r", w.m.ID, "0.2.2")); r.Status != http.StatusAccepted {
			t.Fatalf("request %d: %d %s", i, r.Status, r.Body)
		}
		cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	}
	if r := postOp(w.b, w.m.ID, "uk-r", updateDoc("uk-r", w.m.ID, "0.2.2")); r.Status != http.StatusTooManyRequests || r.Error() != "rate_limited" {
		t.Errorf("past %d a machine: %d %s", live.UpdatesPerMachine, r.Status, r.Body)
	}

	old := updateWorld(t, "0.2.2", stableProto[:5])
	if r := postOp(old.b, old.m.ID, "uk-o", updateDoc("uk-o", old.m.ID, "0.2.2")); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
		t.Errorf("v5 engine: %d %s", r.Status, r.Body)
	}
	for _, cp := range []string{"dev", "0.2.2-rc.1"} {
		w := updateWorld(t, cp, stableProto)
		if r := postOp(w.b, w.m.ID, "uk-d", updateDoc("uk-d", w.m.ID, "0.2.2")); r.Status != http.StatusBadRequest {
			t.Errorf("a control plane at %s, which names no release: %d %s", cp, r.Status, r.Body)
		}
	}
}

// A deploy's engine_release is the one version asked for, in place of the build's own: a
// control plane built from source offers it, and a release build offers it over its own.
func TestMachineUpdateEngineRelease(t *testing.T) {
	parallel(t)
	for _, cp := range []string{"dev", "0.2.2"} {
		w := updateWorld(t, cp, stableProto, func(s *cptest.Setup) { s.Config.EngineRelease = "v0.2.3" })
		if r := postOp(w.b, w.m.ID, "uk-o"+cp, updateDoc("uk-o"+cp, w.m.ID, "0.2.2")); r.Status != http.StatusBadRequest {
			t.Errorf("%s, engine_release v0.2.3: 0.2.2 asked for: %d %s", cp, r.Status, r.Body)
		}
		w.ctl.Quiet(200 * time.Millisecond)
		if r := postOp(w.b, w.m.ID, "uk-s"+cp, updateDoc("uk-s"+cp, w.m.ID, "0.2.3")); r.Status != http.StatusAccepted {
			t.Fatalf("%s, engine_release v0.2.3: %d %s", cp, r.Status, r.Body)
		}
		req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
		if raw, _ := protocol.DecodeBase64URL(req.Request); !bytes.Contains(raw, []byte(`"version":"0.2.3"`)) {
			t.Fatalf("%s: relayed %q", cp, raw)
		}
	}
}

// The release in engine_release_file is the one asked for as soon as the file names it.
func TestMachineUpdateEngineReleaseFile(t *testing.T) {
	parallel(t)
	file := filepath.Join(t.TempDir(), "engine-release")
	w := updateWorld(t, "dev", stableProto, func(s *cptest.Setup) { s.Config.EngineReleaseFile = file })
	for v, want := range map[string]int{"0.2.2": http.StatusBadRequest, "0.2.3": http.StatusAccepted} {
		if err := os.WriteFile(file, []byte("v0.2.3\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if r := postOp(w.b, w.m.ID, "uk-f"+v, updateDoc("uk-f"+v, w.m.ID, v)); r.Status != want {
			t.Errorf("the file names v0.2.3, %s asked for: %d %s", v, r.Status, r.Body)
		}
	}
}

// A request that never reached the machine does not use up its allowance: a machine offline
// for a while can still be updated as soon as it is back.
func TestMachineUpdateOfflineNotCounted(t *testing.T) {
	parallel(t)
	w := updateWorld(t, "0.2.2", stableProto)
	w.ctl.Close()
	eventually(t, "offline", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })
	for i := 0; i <= live.UpdatesPerMachine; i++ {
		if r := postOp(w.b, w.m.ID, "uk-off", updateDoc("uk-off", w.m.ID, "0.2.2")); r.Error() != "unavailable" {
			t.Fatalf("offline request %d: %d %s", i, r.Status, r.Body)
		}
	}
	ctl := w.m.Connect(t, w.h)
	defer ctl.Close()
	eventually(t, "online", func() bool { return w.h.Core.Hub.Online(w.m.ID) })
	for i := 0; i < live.UpdatesPerMachine; i++ {
		if r := postOp(w.b, w.m.ID, "uk-on", updateDoc("uk-on", w.m.ID, "0.2.2")); r.Status != http.StatusAccepted {
			t.Fatalf("back online, request %d: %d %s", i, r.Status, r.Body)
		}
		cptest.Expect[wire.OperationRequestMsg](t, ctl, wait)
	}
	if r := postOp(w.b, w.m.ID, "uk-on", updateDoc("uk-on", w.m.ID, "0.2.2")); r.Error() != "rate_limited" {
		t.Errorf("past %d relayed: %d %s", live.UpdatesPerMachine, r.Status, r.Body)
	}
}
