// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/canary"
	"github.com/lem-app/lem/internal/cp/adminweb"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type deafLive struct{}

func (deafLive) Counts() adminweb.LiveCounts          { return adminweb.LiveCounts{} }
func (deafLive) OnlineMachines() []string             { return nil }
func (deafLive) MachineConnections(string) (int, int) { return 0, 0 }
func (deafLive) Relay() adminweb.RelayState           { return adminweb.RelayState{} }

// Everything the control plane keeps, writes down or shows its operator.
func everythingKept(t *testing.T, h *cptest.Harness, logs, user, machine string) map[string][]byte {
	t.Helper()
	out := map[string][]byte{"the log": []byte(logs)}
	files, err := filepath.Glob(filepath.Join(h.Dir, "cp.db*"))
	if err != nil || len(files) < 2 {
		t.Fatalf("the database and its WAL: %v %v", files, err)
	}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		out[filepath.Base(f)] = b
	}
	r, err := store.OpenReader(t.Context(), filepath.Join(h.Dir, "cp.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	a, err := adminweb.New(adminweb.Options{Source: r, Views: adminweb.AuditViews(h.Core.DB), Live: deafLive{},
		Config: h.Core.Config, Started: time.Now(), Now: h.Clock.Now})
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"overview", "service", "users", "users/" + user, "machines", "machines/" + machine, "enrollments",
		"signups", "reports", "relay", "audit", "system"} {
		w := httptest.NewRecorder()
		a.ServeHTTP(w, httptest.NewRequest(http.MethodGet, adminweb.APIPrefix+"v1/"+p, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("admin %s: %d %s", p, w.Code, w.Body)
		}
		out["admin "+p] = w.Body.Bytes()
	}
	return out
}

// An engine from before sealed names, and one that seals them and still puts one in the clear
// beside them, as one with a fault would: the control plane keeps it nowhere.
func TestReadableNameFromAnEngineIsKeptNowhere(t *testing.T) {
	const first, second, app, shared = `canary-payroll-7731 "ü"`, "canary-renamed-90e2", "canary-app-5f1c", "canary-shared-3b6d"
	run := func(proto int) map[string][]byte {
		t.Helper()
		var logs syncBuffer
		prev := slog.Default()
		slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
		t.Cleanup(func() { slog.SetDefault(prev) })
		h := cptest.New(t, cptest.WithFastTiming, cptest.WithSharing)
		a := wsSignedIn(t, h, cptest.Alice.Subject)
		m := cptest.EnrollMachine(t, a.Browser, h.NewEngine("192.0.2.10"))
		m.Proto = []int{wire.Version, wire.VersionSealed, wire.VersionLock, proto}
		s := m.Connect(t, h)
		it := cptest.Terminal(wsTerm)
		if proto >= wire.VersionNames {
			it.Name = protocol.EncodeBase64URL(bytes.Repeat([]byte{7}, protocol.SealedNameLen))
		}
		ap := cptest.App("app_01JDX5Q0Z8K3M4N5P6R7S8T9A1", 5173)
		ap.Label, ap.Name = app, it.Name
		var answers []byte
		for i, label := range []string{first, second} {
			it.Label = label
			m.Snapshot(t, s, uint64(i+1), it, ap)
			answers = append(answers, a.Do(http.MethodGet, "/v1/machines/"+m.ID+"/resources?names=1", nil).Body...)
		}
		for _, body := range []map[string]any{
			{"machine_id": m.ID, "resource": wsTerm, "role": "terminal.viewer"},
			{"machine_id": m.ID, "resource": wsTerm, "role": "terminal.viewer", "shared_name": shared},
		} {
			r := a.Do(http.MethodPost, "/v1/shares", body)
			if r.Status != http.StatusCreated {
				t.Fatalf("share: %d %s", r.Status, r.Body)
			}
			answers = append(answers, r.Body...)
		}
		answers = append(answers, a.Do(http.MethodGet, "/v1/shares", nil).Body...)
		kept := everythingKept(t, h, logs.String(), a.user, m.ID)
		kept["the owner's answers"] = answers
		return kept
	}
	for _, proto := range []int{wire.VersionLock, wire.VersionNames} {
		kept := run(proto)
		for _, c := range []string{first, second, app} {
			if in := canary.In(kept, c); len(in) != 0 {
				t.Errorf("at %d: %q is in %v", proto, c, in)
			}
		}
		// The search itself: a share's own name is stored and shown to its owner.
		if in := canary.In(kept, shared); len(in) < 2 {
			t.Errorf("at %d: the search found %q only in %v", proto, shared, in)
		}
	}
}
