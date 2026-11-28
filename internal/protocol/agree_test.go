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

package protocol

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"testing"
)

// TestGoAndJSAgree runs the browser module over every browser-role vector
// (internal/control/web/test/agree.mjs) and compares its results with this
// package's, case by case. It compares the two implementations with each
// other, not with the files' expectations, so a wrong expectation that
// both happened to match elsewhere would still not hide a disagreement.
//
// It needs node. The Docker test image provides it and sets
// LEM_REQUIRE_NODE=1, so there a missing node fails the test instead of
// skipping it.
func TestGoAndJSAgree(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("LEM_REQUIRE_NODE") != "" {
			t.Fatal("node not found and LEM_REQUIRE_NODE is set")
		}
		t.Skip("node not found")
	}
	cmd := exec.Command(node, "internal/control/web/test/agree.mjs")
	cmd.Dir = "../.."
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("agree.mjs: %v\n%s", err, stderr.String())
	}
	var js map[string]outcome
	if err := json.Unmarshal(out, &js); err != nil {
		t.Fatalf("agree.mjs output: %v", err)
	}

	goOut := computeIdentity(t, loadIdentity(t), true)
	pf := loadPermits(t)
	addPermit := func(id, token string) {
		h := PermitHash([]byte(token))
		goOut["permit/"+id] = outcome{OK: true, Value: hex.EncodeToString(h[:])}
	}
	for _, c := range pf.Connection {
		addPermit(c.ID, c.Token)
	}
	for _, c := range pf.Operation {
		addPermit(c.ID, c.Token)
	}
	for _, c := range pf.OpRequest {
		addPermit(c.ID, c.Token)
	}
	for _, r := range pf.Replay {
		for _, s := range r.Steps {
			addPermit(r.ID+"/"+s.ID, s.Token)
		}
	}

	for _, k := range sortedKeys(goOut) {
		j, ok := js[k]
		if !ok {
			t.Errorf("%s: computed by Go, not by JS", k)
			continue
		}
		if j != goOut[k] {
			t.Errorf("%s: Go %+v, JS %+v", k, goOut[k], j)
		}
	}
	for k := range js {
		if _, ok := goOut[k]; !ok {
			t.Errorf("%s: computed by JS, not by Go", k)
		}
	}
	if len(goOut) < 300 {
		t.Fatalf("only %d shared cases", len(goOut))
	}
	t.Logf("Go and JS agree on %d cases", len(goOut))
}
