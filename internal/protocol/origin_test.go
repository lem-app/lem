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
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type originVectors struct {
	Suffix string `json:"origin_suffix"`
	Labels []struct {
		ID         string `json:"id"`
		CPOrigin   string `json:"cp_origin"`
		UserID     string `json:"user_id"`
		MachineID  string `json:"machine_id"`
		ResourceID string `json:"resource_id"`
		Core       string `json:"core"`
		Host       string `json:"host"`
	} `json:"labels"`
	Rejects []struct {
		ID         string `json:"id"`
		CPOrigin   string `json:"cp_origin"`
		UserID     string `json:"user_id"`
		MachineID  string `json:"machine_id"`
		ResourceID string `json:"resource_id"`
	} `json:"rejects"`
	Hosts []struct {
		Host string `json:"host"`
		OK   bool   `json:"ok"`
	} `json:"hosts"`
	// TabHosts are ADR-0014's t hosts: CP is what the control plane's
	// regex (IsOriginHost) must say.
	TabHosts []struct {
		Host string `json:"host"`
		CP   bool   `json:"cp"`
	} `json:"tab_hosts"`
}

// TestOriginVectors: ADR-0003 O-01, the Go side (lem-label.test.mjs is the
// browser side, gen-origin-vectors.mjs the independent generator).
func TestOriginVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(vectorDir, "vectors", "origin-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v originVectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Labels) < 10 || len(v.Rejects) < 10 || len(v.Hosts) < 10 {
		t.Fatalf("vector file too small: %d labels, %d rejects, %d hosts", len(v.Labels), len(v.Rejects), len(v.Hosts))
	}
	seen := map[string]string{}
	for _, l := range v.Labels {
		core, err := OriginCore(l.CPOrigin, l.UserID, l.MachineID, l.ResourceID)
		if err != nil {
			t.Errorf("%s: %v", l.ID, err)
			continue
		}
		if core != l.Core {
			t.Errorf("%s: core %s, want %s", l.ID, core, l.Core)
		}
		host, _ := OriginHost(l.CPOrigin, l.UserID, l.MachineID, l.ResourceID, v.Suffix)
		if host != l.Host {
			t.Errorf("%s: host %s, want %s", l.ID, host, l.Host)
		}
		if other, dup := seen[host]; dup {
			t.Errorf("%s and %s collide", l.ID, other)
		}
		seen[host] = l.ID
		if !IsOriginHost(host, v.Suffix) {
			t.Errorf("%s: own host %s is not an origin host", l.ID, host)
		}
	}
	for _, r := range v.Rejects {
		if _, err := OriginCore(r.CPOrigin, r.UserID, r.MachineID, r.ResourceID); err == nil {
			t.Errorf("%s: accepted", r.ID)
		}
	}
	for _, h := range v.Hosts {
		if got := IsOriginHost(h.Host, v.Suffix); got != h.OK {
			t.Errorf("IsOriginHost(%q) = %v, want %v", h.Host, got, h.OK)
		}
	}
	if len(v.TabHosts) < 5 {
		t.Fatalf("%d tab hosts", len(v.TabHosts))
	}
	for _, h := range v.TabHosts {
		if got := IsOriginHost(h.Host, v.Suffix); got != h.CP {
			t.Errorf("IsOriginHost(%q) = %v, want %v (ADR-0014 OT-22)", h.Host, got, h.CP)
		}
	}
	if IsOriginHost(v.Labels[0].Host, "") {
		t.Error("an empty suffix matched")
	}
}
