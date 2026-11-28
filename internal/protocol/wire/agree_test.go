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

package wire

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"testing"
)

// TestGoAndJSAgreeWire runs lem-wire.js over every wire vector and
// compares its decision with this package's, case by case (not with the
// files' expectations). In the Docker test image node is required.
func TestGoAndJSAgreeWire(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("LEM_REQUIRE_NODE") != "" {
			t.Fatal("node not found and LEM_REQUIRE_NODE is set")
		}
		t.Skip("node not found")
	}
	cmd := exec.Command(node, "internal/control/web/test/agree-wire.mjs")
	cmd.Dir = root
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("agree-wire.mjs: %v\n%s", err, stderr.String())
	}
	var js map[string]struct {
		OK   bool   `json:"ok"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal(out, &js); err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, ch := range Contract().Channels {
		for _, c := range loadCases(t, ch.Name) {
			k := ch.Name + "/" + c.ID
			j, ok := js[k]
			if !ok {
				t.Errorf("%s: not computed by JS", k)
				continue
			}
			name, err := validateCase(ch.Name, c)
			if (err == nil) != j.OK || (err == nil && name != j.Name) {
				t.Errorf("%s: Go ok=%v (%v) name=%q, JS ok=%v name=%q", k, err == nil, err, name, j.OK, j.Name)
			}
			n++
		}
	}
	if n != len(js) {
		t.Errorf("Go checked %d cases, JS %d", n, len(js))
	}
	t.Logf("Go and JS agree on %d wire cases", n)
}
