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

package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/agent/devstate"
	"github.com/lem-app/lem/internal/agent/hostagent"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func lem(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var out, errb bytes.Buffer
	code := run(args, strings.NewReader(""), &out, &errb)
	return code, out.String(), errb.String()
}

func stateHome(t *testing.T) string {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("non-root only")
	}
	home := t.TempDir()
	t.Setenv("XDG_STATE_HOME", home)
	return filepath.Join(home, "lem")
}

// Only the alpha commands exist; the BitBang CLI's are gone.
func TestOnlyTheAlphaCommands(t *testing.T) {
	stateHome(t)
	for _, args := range [][]string{
		nil, {"serve"}, {"connect", "x"}, {"share"}, {"link"}, {"grant"}, {"cp", "a", "b"},
		{"devices"}, {"agent"}, {"agent", "start"}, {"status", "extra"},
	} {
		if code, _, stderr := lem(t, args...); code != 2 || !strings.Contains(stderr, "lem enroll") {
			t.Errorf("%v: exit %d", args, code)
		}
	}
	if code, out, _ := lem(t, "version"); code != 0 || !strings.HasPrefix(out, "lem ") {
		t.Fatalf("version: %d %q", code, out)
	}
}

// N-07 at the command line: not a terminal and no --expect-* flags means
// enrollment refuses to start.
func TestEnrollRefusesUnattendedWithoutBothFlags(t *testing.T) {
	path := stateHome(t)
	for _, args := range [][]string{
		{"enroll", "--cp", "https://lem.example"},
		{"enroll", "--cp", "https://lem.example", "--expect-issuer", "https://accounts.google.com"},
		{"enroll", "--cp", "https://lem.example", "--expect-account", "a@example.com"},
	} {
		code, _, stderr := lem(t, args...)
		if code != 2 || !strings.Contains(stderr, "--expect-issuer and --expect-account") {
			t.Errorf("%v: exit %d, %q", args, code, stderr)
		}
	}
	if _, err := os.Stat(filepath.Join(path, devstate.KeyFile)); err == nil {
		t.Fatal("a key was made")
	}
	if code, _, _ := lem(t, "enroll"); code != 2 {
		t.Fatal("enroll without --cp")
	}
}

func TestStatusAndAgentBeforeEnrollment(t *testing.T) {
	stateHome(t)
	if code, out, _ := lem(t, "status"); code != 1 || !strings.Contains(out, "not enrolled") {
		t.Fatalf("status: %d %q", code, out)
	}
	if code, _, stderr := lem(t, "agent", "run"); code != 1 || !strings.Contains(stderr, "identity.key") {
		t.Fatalf("agent run: %d %q", code, stderr)
	}
}

// N-14: identity.key 0644 makes `lem agent run` refuse to start.
func TestAgentRefusesALooseKey(t *testing.T) {
	path := stateHome(t)
	d, err := devstate.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	k, _ := devstate.GenerateKey()
	if err := d.SaveKey(k); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(path, devstate.KeyFile), 0o644); err != nil {
		t.Fatal(err)
	}
	if code, _, stderr := lem(t, "agent", "run"); code != 1 || !strings.Contains(stderr, "0644") {
		t.Fatalf("agent run with a 0644 key: %d %q", code, stderr)
	}
}

func TestStatusShowsEnrollmentAndControlState(t *testing.T) {
	path := stateHome(t)
	d, err := devstate.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	k, _ := devstate.GenerateKey()
	_ = d.SaveKey(k)
	pub := k.Public()
	if err := d.SaveEnrollment(&devstate.Enrollment{
		CPOrigin: "https://lem.example", MachineID: "m_1", KeyVersion: 1,
		Owner:           devstate.Owner{Iss: "https://lem.example", Sub: "u_1", Ten: "t_1"},
		PermitAnchors:   []devstate.Anchor{{Kid: "k", Pub: protocol.EncodeBase64URL(pub[:])}},
		ContinuityToken: protocol.EncodeBase64URL(make([]byte, 32)),
	}); err != nil {
		t.Fatal(err)
	}
	code, out, _ := lem(t, "status")
	if code != 0 || !strings.Contains(out, "m_1") || !strings.Contains(out, k.Fingerprint()) || !strings.Contains(out, "never run") {
		t.Fatalf("%d %q", code, out)
	}
	_ = d.SaveStatus(devstate.Status{PID: os.Getpid(), Control: devstate.ControlConnected, Connections: 2})
	if _, out, _ := lem(t, "status"); !strings.Contains(out, "control channel: connected") || !strings.Contains(out, "connections:     2") {
		t.Fatalf("%q", out)
	}
	_ = d.SaveStatus(devstate.Status{PID: 1 << 30, Control: devstate.ControlConnected})
	if _, out, _ := lem(t, "status"); !strings.Contains(out, "not running") {
		t.Fatalf("a dead pid shown as connected: %q", out)
	}
}

// The interim resource side serves nothing, within the wire contract.
func TestNoResourcesIsInert(t *testing.T) {
	r := newNoResources()
	if r.Exists(protocol.Ref{Kind: protocol.KindTerminal, ID: "trm_01J0000000000000000000000A"}) {
		t.Fatal("exists")
	}
	if _, err := r.OpenTerminalStream(protocol.Grant{}, protocol.Ref{}, hostagent.AttachControl); err == nil {
		t.Fatal("opened")
	}
	var got []hostagent.OperationUpdate
	r.ApplyOperation(context.Background(), protocol.Grant{}, hostagent.Operation{}, func(u hostagent.OperationUpdate) { got = append(got, u) })
	if len(got) != 1 || got[0].State != "failed" {
		t.Fatalf("%+v", got)
	}
	if _, err := wire.Encode(wire.ChanControl, &wire.OperationResult{
		Envelope: wire.Envelope{ID: "01J00000000000000000000000"}, RequestID: "01J00000000000000000000000",
		State: got[0].State, Error: got[0].Error,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := wire.Encode(wire.ChanControl, &wire.InventorySnapshot{
		Envelope: wire.Envelope{ID: "01J00000000000000000000000"}, StateID: r.Snapshot().StateID, Resources: []wire.InventoryItem{},
	}); err != nil {
		t.Fatal(err)
	}
}
