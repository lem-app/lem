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

package server_test

import (
	"bytes"
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/server"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func machinesOf(t *testing.T, b *cptest.Browser) []wire.MachineSummary {
	t.Helper()
	return cptest.Body[wire.MachineListResponse](t, b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response").Machines
}

// listedAs waits for b's list to hold exactly one machine for which ok
// holds: the hello is recorded just after hello_ack is sent.
func listedAs(t *testing.T, b *cptest.Browser, what string, ok func(wire.MachineSummary) bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		ms := machinesOf(t, b)
		if len(ms) == 1 && ok(ms[0]) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: %+v", what, ms)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// The machine list carries the engine version of each machine's last
// hello: absent before one, kept while the machine is offline, replaced by
// the next hello, and in its owner's list only.
func TestMachineListEngineVersion(t *testing.T) {
	h := cptest.New(t, cptest.WithFastTiming)
	alice, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	bob, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	m := cptest.EnrollMachine(t, alice, h.NewEngine("192.0.2.10"))

	if ms := machinesOf(t, alice); len(ms) != 1 || ms[0].EngineVersion != "" {
		t.Fatalf("before any hello: %+v", ms)
	}
	m.EngineVersion = "lem-0.1.3"
	ctl := m.Connect(t, h)
	listedAs(t, alice, "after the hello", func(s wire.MachineSummary) bool {
		return s.Online && s.EngineVersion == "lem-0.1.3"
	})

	// Another tenant's list carries neither the machine nor its version.
	r := bob.Do(http.MethodGet, "/v1/machines", nil)
	if ms := cptest.Body[wire.MachineListResponse](t, r, "machine.list.response").Machines; len(ms) != 0 ||
		bytes.Contains(r.Body, []byte("lem-0.1.3")) {
		t.Fatalf("Bob's list: %s", r.Body)
	}

	// Offline, the machine still shows the version it last said.
	ctl.Close()
	listedAs(t, alice, "offline", func(s wire.MachineSummary) bool {
		return !s.Online && s.EngineVersion == "lem-0.1.3"
	})

	// The next hello's version replaces it.
	m.EngineVersion = "lem-0.1.4"
	ctl = m.Connect(t, h)
	defer ctl.Close()
	listedAs(t, alice, "after an update", func(s wire.MachineSummary) bool {
		return s.Online && s.EngineVersion == "lem-0.1.4"
	})
}

// me.response names the release this control plane was built as, and
// nothing for any other build.
func TestMeLatestEngineVersion(t *testing.T) {
	for _, c := range []struct{ version, want string }{
		{"0.1.4", "v0.1.4"},
		{"12.0.345", "v12.0.345"},
		{"dev", ""},
		{"", ""},
		{"untagged", ""},
		{"v0.1.4", ""}, // the release build stamps the version without its v
		{"0.1.4-rc.1", ""},
		{"0.01.4", ""},
		{"0.1", ""},
		{"0.1.4\n", ""},
	} {
		if got := server.LatestEngineVersion(c.version); got != c.want {
			t.Errorf("LatestEngineVersion(%q) = %q, want %q", c.version, got, c.want)
		}
	}

	h := cptest.New(t, func(s *cptest.Setup) { s.Server.Version = "0.1.4" })
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	if me := cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response"); me.LatestEngineVersion != "v0.1.4" {
		t.Fatalf("a release build: %+v", me)
	}
	dev := cptest.New(t, func(s *cptest.Setup) { s.Server.Version = "dev" })
	b, _, _ = signedIn(t, dev, "idp", cptest.Alice.Subject)
	r := b.Do(http.MethodGet, "/v1/me", nil)
	if me := cptest.Body[wire.MeResponse](t, r, "me.response"); me.LatestEngineVersion != "" ||
		bytes.Contains(r.Body, []byte("latest_engine_version")) {
		t.Fatalf("a development build: %s", r.Body)
	}
}
