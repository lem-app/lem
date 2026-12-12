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
	"reflect"
	"testing"
)

func TestRelayURLTier(t *testing.T) {
	for u, want := range map[string]int{
		"stun:turn.example.org:3478":                0,
		"stuns:turn.example.org:5349":               0,
		"turn:turn.example.org:3478":                1,
		"turn:turn.example.org:3478?transport=udp":  1,
		"TURN:turn.example.org:3478?transport=UDP":  1,
		"turn:turn.example.org:3478?transport=tcp":  2,
		"turns:turn.example.org:443?transport=tcp":  2,
		"turns:turn.example.org:443":                2,
		"turn:[2001:db8::1]:3478?transport=udp":     1,
		"turn:[2001:db8::1]:3478?x=1&transport=tcp": 2,
	} {
		if got := RelayURLTier(u); got != want {
			t.Errorf("RelayURLTier(%q) = %d, want %d", u, got, want)
		}
	}
}

// The control plane's servers as production configures them
// (docs/operations/coturn.md): STUN alone, then turn: over UDP and turns:
// on 443 under one credential.
func TestRelayTiersSplitsProduction(t *testing.T) {
	servers := []ICEServer{
		{URLs: []string{"stun:turn.example.org:3478"}},
		{URLs: []string{"turn:turn.example.org:3478?transport=udp", "turns:turn.example.org:443?transport=tcp"}, Username: "1:h", Credential: "c"},
	}
	first, fallback, ok := RelayTiers(servers)
	if !ok {
		t.Fatal("not split")
	}
	if want := []ICEServer{
		{URLs: []string{"stun:turn.example.org:3478"}},
		{URLs: []string{"turn:turn.example.org:3478?transport=udp"}, Username: "1:h", Credential: "c"},
	}; !reflect.DeepEqual(first, want) {
		t.Fatalf("first %+v", first)
	}
	if want := []ICEServer{
		{URLs: []string{"stun:turn.example.org:3478"}},
		{URLs: []string{"turns:turn.example.org:443?transport=tcp"}, Username: "1:h", Credential: "c"},
	}; !reflect.DeepEqual(fallback, want) {
		t.Fatalf("fallback %+v", fallback)
	}
}

// One tier alone is not split: the servers are used as they are.
func TestRelayTiersNeedsBoth(t *testing.T) {
	for _, servers := range [][]ICEServer{
		nil,
		{{URLs: []string{"stun:a:3478"}}},
		{{URLs: []string{"turn:a:3478"}, Username: "u", Credential: "c"}},
		{{URLs: []string{"turns:a:443"}, Username: "u", Credential: "c"}},
	} {
		if _, _, ok := RelayTiers(servers); ok {
			t.Errorf("%+v was split", servers)
		}
	}
}
