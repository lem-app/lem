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

package resources

import (
	"context"
	"encoding/json"
	"net/http"
	"net/netip"
	"os"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// originVectors is the part of protocol/vectors/origin-v1.json the engine
// uses: the browser checks the same file (lem-label.test.mjs), so an app's
// own origin is the same string on both sides.
type originVectors struct {
	Suffix string `json:"origin_suffix"`
	Labels []struct {
		ID         string `json:"id"`
		CPOrigin   string `json:"cp_origin"`
		UserID     string `json:"user_id"`
		MachineID  string `json:"machine_id"`
		ResourceID string `json:"resource_id"`
		Host       string `json:"host"`
	} `json:"labels"`
	Origins []struct {
		Label  string `json:"label"`
		Port   int    `json:"origin_port"`
		Origin string `json:"origin"`
	} `json:"origins"`
}

func loadOriginVectors(t *testing.T) originVectors {
	t.Helper()
	b, err := os.ReadFile("../../../protocol/vectors/origin-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var v originVectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// TestAppOriginVectors: the engine's own-origin computation (the Origin
// rule's input) equals every full-origin vector, which the browser's
// resourceOrigin also equals.
func TestAppOriginVectors(t *testing.T) {
	t.Parallel()
	v := loadOriginVectors(t)
	if len(v.Origins) < 4 {
		t.Fatalf("only %d origin vectors", len(v.Origins))
	}
	for _, o := range v.Origins {
		found := false
		for _, l := range v.Labels {
			if l.ID != o.Label {
				continue
			}
			found = true
			got, err := Origins{Suffix: v.Suffix, Port: o.Port}.AppOrigin(l.CPOrigin, l.UserID, l.MachineID, l.ResourceID)
			if err != nil || got != o.Origin {
				t.Errorf("%s port %d: %q, %v; want %q", o.Label, o.Port, got, err, o.Origin)
			}
		}
		if !found {
			t.Errorf("origin vector names no label %q", o.Label)
		}
	}
	for _, l := range v.Labels {
		got, err := Origins{Suffix: v.Suffix}.AppOrigin(l.CPOrigin, l.UserID, l.MachineID, l.ResourceID)
		if err != nil || got != "https://"+l.Host {
			t.Errorf("%s: %q, %v; want https://%s", l.ID, got, err, l.Host)
		}
	}
}

func TestOriginsValidate(t *testing.T) {
	t.Parallel()
	for _, o := range []Origins{{Port: 443}, {Port: -1}, {Port: 65536}, {Suffix: "U.lem.test"}, {Suffix: ".u.lem.test"}, {Suffix: "u.lem.test:8443"}} {
		if o.validate() == nil {
			t.Errorf("%+v accepted", o)
		}
	}
}

// TestSetOriginsReachesTheOriginRule: until hello_ack delivers the origin
// configuration every Origin is foreign; after SetOrigins the app's own
// origin is rewritten and passes.
func TestSetOriginsReachesTheOriginRule(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	if err := e.m.SetOrigins(Origins{}); err != nil { // as before the first hello_ack
		t.Fatal(err)
	}
	web := newWebApp(t)
	id := e.createApp(web.port)
	own, err := Origins{Suffix: "u.lem.test", Port: 8443}.AppOrigin(owner.Issuer, owner.Subject, machineID, id)
	if err != nil {
		t.Fatal(err)
	}
	post := func() error {
		u, err := e.m.openApp(context.Background(), e.lease(app(id), protocol.ActAppOpen), app(id), netip.Addr{})
		if err != nil {
			t.Fatal(err)
		}
		defer u.Close()
		req, _ := http.NewRequest("POST", "http://x/post", strings.NewReader("x"))
		req.Header.Set("Origin", own)
		resp, err := u.RoundTrip(req)
		if err == nil {
			_ = resp.Body.Close()
		}
		return err
	}
	if err := post(); resource.CodeOf(err) != resource.ErrPermissionDenied {
		t.Fatalf("before SetOrigins: %v, want permission_denied", err)
	}
	if err := e.m.SetOrigins(Origins{Suffix: "u.lem.test", Port: 443}); err == nil {
		t.Fatal("SetOrigins accepted port 443")
	}
	if err := e.m.SetOrigins(Origins{Suffix: "u.lem.test", Port: 8443}); err != nil {
		t.Fatal(err)
	}
	if err := post(); err != nil {
		t.Fatalf("after SetOrigins: %v", err)
	}
}
