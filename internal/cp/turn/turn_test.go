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

package turn_test

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base32"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/turn"
)

const secret = "turn-secret-0123456789abcdef0123456789"

// Lem's ID form (internal/cp/token: "u_" + 26 Crockford).
const (
	alice = "u_01J00000000000000000000ALC"
	bob   = "u_01J00000000000000000000B0B"
)

// The relay meter's grammar for the username.
var usernameRe = regexp.MustCompile(`^(\d+):([a-z2-7]{16})$`)

func mint(t *testing.T, m *turn.Minter, user, machine string) (expiry int64, handle string) {
	t.Helper()
	return mintIn(t, m, user, machine, turn.Own)
}

func mintIn(t *testing.T, m *turn.Minter, user, machine string, pool turn.Pool) (expiry int64, handle string) {
	t.Helper()
	ice, err := m.ICEServers(user, machine, pool)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range ice {
		if s.Username == "" {
			continue
		}
		g := usernameRe.FindStringSubmatch(s.Username)
		if g == nil {
			t.Fatalf("username %q is not <expiry>:<16 base32>", s.Username)
		}
		if s.Credential != turn.Credential(secret, s.Username) {
			t.Fatalf("credential %q for %q", s.Credential, s.Username)
		}
		expiry, _ = strconv.ParseInt(g[1], 10, 64)
		return expiry, g[2]
	}
	t.Fatalf("no TURN entry in %+v", ice)
	return 0, ""
}

// coturn's user-quota keys on the username minus its timestamp: a
// per-connection suffix would give every harvested credential its own quota.
func TestHandleIsPerUser(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	m := turn.New(turn.Config{URLs: []string{"stun:t:3478", "turn:t:3478?transport=udp"}, Secret: secret, TTL: 10 * time.Minute},
		func() time.Time { return now })
	e1, a1 := mint(t, m, alice, "m_one")
	now = now.Add(7 * time.Minute)
	e2, a2 := mint(t, m, alice, "m_two")
	_, b1 := mint(t, m, bob, "m_one")
	if a1 != a2 {
		t.Fatalf("one user's connections have handles %q and %q", a1, a2)
	}
	if e2-e1 != 7*60 {
		t.Fatalf("expiries %d, %d: want each mint's own", e1, e2)
	}
	if a1 == b1 {
		t.Fatalf("alice and bob share the handle %q", a1)
	}
	if a1 != turn.Handle(secret, alice) || b1 != turn.Handle(secret, bob) {
		t.Fatal("the minted handle is not Handle(secret, user)")
	}
	// 80 bits: a collision here means a derivation that ignores most of the ID.
	seen := map[string]string{}
	for i := 0; i < 5000; i++ {
		u := "u_01J" + strings.Repeat("0", 17) + strconv.FormatInt(int64(100000+i), 10)[:6]
		h := turn.Handle(secret, u)
		if o, ok := seen[h]; ok {
			t.Fatalf("%s and %s share the handle %s", o, u, h)
		}
		seen[h] = u
	}
}

func TestHandleHidesTheUserID(t *testing.T) {
	h := turn.Handle(secret, alice)
	if len(h) != turn.HandleLen || !regexp.MustCompile(`^[a-z2-7]{16}$`).MatchString(h) {
		t.Fatalf("handle %q", h)
	}
	if turn.Handle("another-secret-0123456789abcdef0123", alice) == h {
		t.Fatal("the handle does not depend on the secret, so anyone can compute it from the ID")
	}
	lower := strings.ToLower(alice)
	for i := 0; i+4 <= len(lower); i++ {
		if strings.Contains(h, lower[i:i+4]) {
			t.Fatalf("handle %q contains %q of the user ID", h, lower[i:i+4])
		}
	}
	for _, enc := range []*base32.Encoding{base32.StdEncoding, base32.HexEncoding} {
		plain := strings.ToLower(enc.WithPadding(base32.NoPadding).EncodeToString([]byte(alice)))
		if strings.HasPrefix(plain, h) || strings.Contains(plain, h[:8]) {
			t.Fatalf("handle %q is a base32 encoding of the user ID", h)
		}
	}
	k := hmac.New(sha256.New, []byte(secret))
	k.Write([]byte("lem relay handle v1"))
	mac := hmac.New(sha256.New, k.Sum(nil))
	mac.Write([]byte(alice))
	want := strings.ToLower(base32.StdEncoding.EncodeToString(mac.Sum(nil)))[:16]
	if h != want {
		t.Fatalf("Handle = %q, want %q", h, want)
	}
}

func TestNoSecretNoHandle(t *testing.T) {
	m := turn.New(turn.Config{URLs: []string{"stun:t:3478", "turn:t:3478"}, TTL: time.Minute}, nil)
	for _, pool := range turn.Pools {
		ice, err := m.ICEServers(alice, "m", pool)
		if err != nil {
			t.Fatal(err)
		}
		for _, s := range ice {
			if s.Username != "" || s.Credential != "" {
				t.Fatalf("minted without a secret: %+v", s)
			}
		}
	}
}

// A hostile shared app holding every credential it is given must fill only
// the shared pool, apart from the user's own connections.
func TestSharedHandle(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	m := turn.New(turn.Config{URLs: []string{"stun:t:3478", "turn:t:3478?transport=udp"}, Secret: secret, TTL: 10 * time.Minute},
		func() time.Time { return now })
	_, own := mintIn(t, m, alice, "m_one", turn.Own)
	_, sh1 := mintIn(t, m, alice, "m_one", turn.Shared)
	now = now.Add(5 * time.Minute)
	_, sh2 := mintIn(t, m, alice, "m_other", turn.Shared)
	_, bobOwn := mintIn(t, m, bob, "m_one", turn.Own)
	_, bobShared := mintIn(t, m, bob, "m_one", turn.Shared)
	if own == sh1 {
		t.Fatalf("alice's own and shared connections share the handle %q: one user-quota for both", own)
	}
	if sh1 != sh2 {
		t.Fatalf("alice's shared connections have handles %q and %q: a quota per share", sh1, sh2)
	}
	if own != turn.Handle(secret, alice) || sh1 != turn.SharedHandle(secret, alice) {
		t.Fatal("the minted handles are not Handle and SharedHandle")
	}
	if turn.PoolHandle(secret, alice, turn.Own) != own || turn.PoolHandle(secret, alice, turn.Shared) != sh1 {
		t.Fatal("PoolHandle is not the pool's handle")
	}
	all := map[string]bool{own: true, sh1: true, bobOwn: true, bobShared: true}
	if len(all) != 4 {
		t.Fatalf("two of alice's and bob's handles coincide: %q %q %q %q", own, sh1, bobOwn, bobShared)
	}
	if turn.SharedHandle("another-secret-0123456789abcdef0123", alice) == sh1 {
		t.Fatal("the shared handle does not depend on the secret")
	}
	owns := map[string]bool{}
	for i := 0; i < 5000; i++ {
		owns[turn.Handle(secret, "u_01J"+strings.Repeat("0", 17)+strconv.Itoa(100000+i))] = true
	}
	for i := 0; i < 5000; i++ {
		if owns[turn.SharedHandle(secret, "u_01J"+strings.Repeat("0", 17)+strconv.Itoa(100000+i))] {
			t.Fatal("a shared handle is some user's own handle")
		}
	}
	k := hmac.New(sha256.New, []byte(secret))
	k.Write([]byte("lem relay shared handle v1"))
	mac := hmac.New(sha256.New, k.Sum(nil))
	mac.Write([]byte(alice))
	if want := strings.ToLower(base32.StdEncoding.EncodeToString(mac.Sum(nil)))[:16]; sh1 != want {
		t.Fatalf("SharedHandle = %q, want %q", sh1, want)
	}
	for _, bad := range []turn.Pool{"visitor", ""} {
		if _, err := m.ICEServers(alice, "m_one", bad); err == nil {
			t.Fatalf("a mint under the pool %q", bad)
		}
	}
}

// A shared app can make its guest's runtime mint on cue (a frame that reports
// failed, so auto falls back to relay); that must spend shared mints only.
func TestMintLimitPerPool(t *testing.T) {
	for _, c := range []struct{ spent, other turn.Pool }{{turn.Shared, turn.Own}, {turn.Own, turn.Shared}} {
		m := turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: secret, TTL: time.Minute}, nil)
		for i := 0; i < turn.MintsPerUser; i++ {
			// Across machines, so only the per-user limit is reached.
			if _, err := m.ICEServers(alice, "m_"+strconv.Itoa(i%3), c.spent); err != nil {
				t.Fatalf("%s mint %d: %v", c.spent, i, err)
			}
		}
		if _, err := m.ICEServers(alice, "m_9", c.spent); err != turn.ErrLimited {
			t.Fatalf("over the %s pool's mint limit: %v", c.spent, err)
		}
		if _, err := m.ICEServers(alice, "m_9", c.other); err != nil {
			t.Fatalf("with alice's %s mints spent, her %s pool's mint: %v", c.spent, c.other, err)
		}
		if _, err := m.ICEServers(bob, "m_9", c.spent); err != nil {
			t.Fatalf("another user: %v", err)
		}
	}
}
