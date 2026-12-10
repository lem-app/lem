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

package workspace

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/lem-app/lem/internal/protocol/wire"
)

type checkCase struct {
	ID   string `json:"id"`
	Rule int    `json:"rule"`
	Note string `json:"note"`
	JSON string `json:"json"`
}

func loadCheckCases(t *testing.T) []checkCase {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "protocol", "vectors", "wire", "workspace-v2.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Cases []checkCase `json:"cases"`
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) == 0 {
		t.Fatal("no workspace-v2 cases")
	}
	return f.Cases
}

// decodeState decodes a case's state as the CP does, inside a
// workspace.put.request: every case passes the schema, so what refuses it
// is Check.
func decodeState(t *testing.T, c checkCase) wire.WorkspaceState {
	t.Helper()
	v, err := wire.Decode(wire.ChanHTTP, "workspace.put.request",
		[]byte(`{"user_id":"u_01JDX5Q0Z8K3M4N5P6R7S8T9AB","revision":0,"state":`+c.JSON+`}`))
	if err != nil {
		t.Fatalf("%s: the schema refuses it, so Check is never reached: %v", c.ID, err)
	}
	return v.(*wire.WorkspacePutRequest).State
}

// ADR-0015 §4.3, every rule a security control (WB-08): each case of the
// shared vectors is refused by exactly the rule it names, and the rest
// accepted. A case breaks one rule, so a rule's check removed makes its
// cases pass or be refused by another rule's number: either fails here.
func TestCheckVersion2Rules(t *testing.T) {
	refused := map[int]int{}
	for _, c := range loadCheckCases(t) {
		err := Check(decodeState(t, c))
		if c.Rule == 0 {
			if err != nil {
				t.Errorf("%s: refused: %v", c.ID, err)
			}
			continue
		}
		var ce *CheckError
		switch {
		case err == nil:
			t.Errorf("SECURE: %s (rule %d, %s): accepted", c.ID, c.Rule, c.Note)
		case !errors.As(err, &ce) || !errors.Is(err, ErrInvalid):
			t.Errorf("%s: not a CheckError: %v", c.ID, err)
		case ce.Rule != c.Rule:
			t.Errorf("SECURE: %s: refused by rule %d (%v), want rule %d", c.ID, ce.Rule, err, c.Rule)
		}
		refused[c.Rule]++
	}
	for rule := 1; rule <= 7; rule++ {
		if refused[rule] == 0 {
			t.Errorf("rule %d: no case breaks it", rule)
		}
	}
}

// Check passes a document unchanged: it reads the state and keeps nothing.
// The accepted cases decode and encode back to the vector's bytes, so what
// is stored is what was sent.
func TestCheckVersion2RoundTrip(t *testing.T) {
	for _, c := range loadCheckCases(t) {
		if c.Rule != 0 {
			continue
		}
		st := decodeState(t, c)
		b, err := json.Marshal(st)
		if err != nil {
			t.Fatal(err)
		}
		if string(b) != c.JSON {
			t.Errorf("%s: round trip\n got %s\nwant %s", c.ID, b, c.JSON)
		}
		var back wire.WorkspaceState
		if err := json.Unmarshal(b, &back); err != nil || Check(back) != nil {
			t.Errorf("%s: read back as stored: %v, Check %v", c.ID, err, Check(back))
		}
	}
}

// A version and its document must agree: a version-2 state without its
// document, or with v 1, is refused, never checked as the other version.
func TestCheckVersionMismatch(t *testing.T) {
	d := &wire.WorkspaceStateV2{Workspaces: []wire.WorkspaceItem{{ID: "ws_main_01"}}, Cells: []wire.WorkspaceCell{{Weight: WeightTotal}}}
	for name, st := range map[string]wire.WorkspaceState{
		"v2 without a document": {V: 2},
		"v1 with a document":    {V: 1, Tabs: []wire.WorkspaceTab{}, Layout: "single", Panes: []string{"", ""}, V2: d},
		"v3":                    {V: 3, V2: d},
	} {
		if !errors.Is(Check(st), ErrInvalid) {
			t.Errorf("SECURE: %s: accepted", name)
		}
	}
	if err := Check(wire.WorkspaceState{V: 2, V2: d}); err != nil {
		t.Fatalf("the smallest version 2: %v", err)
	}
	if err := Check(Empty()); err != nil {
		t.Fatalf("the empty version 1: %v", err)
	}
}

// MaxBody is the contract's max_bytes for workspace.put.request, which the
// schema-maximal document needs (ADR-0015 M-10: over 16 KiB).
func TestMaxBodyIsTheContracts(t *testing.T) {
	ch, _ := wire.Contract().Channel(wire.ChanHTTP)
	m, ok := ch.Message("workspace.put.request")
	if !ok || m.MaxBytes != MaxBody || MaxBody != 32<<10 {
		t.Fatalf("MaxBody %d, the contract's %d", MaxBody, m.MaxBytes)
	}
}
