// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func recentWorld(t *testing.T, proto int) *world {
	t.Helper()
	w := setup(t)
	w.m.Proto = []int{wire.Version, wire.VersionSealed, proto}
	w.reconnect(t)
	cptest.Expect[wire.AgentView](t, w.ctl, wait) // sent on its own after the hello, to every engine this new
	return w
}

func recentBody(machineID, key string) map[string]any {
	b := cptest.OpBody(machineID, key)
	b["recent"] = true
	return b
}

// Ending every terminal of a machine is admitted as removing it is: the owner alone, after a recent
// sign-in. The permit that says so is the only one the machine restarts them under.
func TestRecentOperationNeedsARecentSignIn(t *testing.T) {
	parallel(t)
	w := recentWorld(t, wire.VersionTerminals)
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	if r := bob.Do(http.MethodPost, "/v1/operations", recentBody(w.m.ID, "r-bob")); r.Status != http.StatusNotFound {
		t.Errorf("another account: %d %s", r.Status, r.Body)
	}
	w.h.Clock.Advance(auth.StepUpMaxAge + time.Second)
	if r := w.b.Do(http.MethodPost, "/v1/operations", recentBody(w.m.ID, "r-old")); r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" {
		t.Errorf("a live session past the window: %d %s, want 401 reauth_required", r.Status, r.Body)
	}
	w.ctl.Quiet(200 * time.Millisecond) // neither reached the engine
	act := func() string {
		t.Helper()
		req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
		payload, _ := protocol.DecodeBase64URL(strings.Split(req.Permit, ".")[1])
		for _, a := range []protocol.Action{protocol.ActMachineOperate, protocol.ActMachineOperateRecent} {
			if bytes.Contains(payload, []byte(`"act":"`+string(a)+`"`)) {
				return string(a)
			}
		}
		return string(payload)
	}
	// The same bytes without the word go out, under the permit that does not say it.
	if r := w.b.Do(http.MethodPost, "/v1/operations", cptest.OpBody(w.m.ID, "r-plain")); r.Status != http.StatusAccepted {
		t.Fatalf("an operation without it: %d %s", r.Status, r.Body)
	}
	if a := act(); a != "machine.operate" {
		t.Errorf("an operation without it went under %s", a)
	}
	w.b.StepUp(cptest.Alice.Subject)
	if r := w.b.Do(http.MethodPost, "/v1/operations", recentBody(w.m.ID, "r-new")); r.Status != http.StatusAccepted {
		t.Fatalf("after the step-up: %d %s", r.Status, r.Body)
	}
	if a := act(); a != "machine.operate_recent" {
		t.Errorf("after the step-up it went under %s", a)
	}
}

func TestRecentOperationToAnOlderEngine(t *testing.T) {
	parallel(t)
	w := recentWorld(t, wire.VersionLockNames)
	if r := w.b.Do(http.MethodPost, "/v1/operations", recentBody(w.m.ID, "r-1")); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
		t.Fatalf("%d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(200 * time.Millisecond)
}

// What the terminals lack is for the machine's owner, for a page that asks, and gone with the engine.
func TestTerminalsLack(t *testing.T) {
	parallel(t)
	w := recentWorld(t, wire.VersionTerminals)
	snapshot := func(seq uint64, lack []string) {
		t.Helper()
		it := cptest.Terminal(trm)
		it.Label = wire.ConstantLabel("terminal")
		w.ctl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.m.StateID, Seq: seq,
			Resources: []wire.InventoryItem{it}, TerminalsLack: lack})
		cptest.Expect[wire.InventoryAck](t, w.ctl, wait)
	}
	snapshot(2, []string{"agents"})
	if got, _ := w.resources(t, "?names=1&terminals=1"); !slices.Equal(got.TerminalsLack, []string{"agents"}) {
		t.Fatalf("asked: %q", got.TerminalsLack)
	}
	for _, q := range []string{"", "?names=1", "?terminals=0"} {
		if _, raw := w.resources(t, q); bytes.Contains(raw, []byte("terminals_lack")) {
			t.Errorf("%q, a page that did not ask: %s", q, raw)
		}
	}
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	if r := bob.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/resources?terminals=1", nil); r.Status != http.StatusNotFound {
		t.Errorf("another account: %d %s", r.Status, r.Body)
	}
	snapshot(2, nil)
	if got, _ := w.resources(t, "?terminals=1"); got.TerminalsLack != nil {
		t.Errorf("after a restart: %q", got.TerminalsLack)
	}
	snapshot(3, []string{"agents"})
	w.ctl.Close()
	eventually(t, "offline", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })
	if got, _ := w.resources(t, "?terminals=1"); got.TerminalsLack != nil || len(got.Resources) != 1 {
		t.Errorf("offline: %+v", got)
	}
}
