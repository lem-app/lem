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

//go:build e2e

package probe

import (
	"crypto/ecdh"
	"crypto/rand"
	"net/http"
	"testing"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// AppDiscover is app.discover with a fresh reply key; the private key
// opens the answer.
func AppDiscover(t *testing.T, machineID string) (*wire.AppDiscover, *ecdh.PrivateKey) {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return &wire.AppDiscover{Key: ULID(), Kind: "app.discover", Target: wire.Ref{Kind: "machine", ID: machineID},
		Args: wire.AppDiscoverArgs{ReplyKey: protocol.EncodeBase64URL(k.PublicKey().Bytes())}}, k
}

// App discovery against a real engine (ADR-0004 §4.4): machine b lists
// the test app's 8082 as its user's own, at 127.0.0.1, with the page
// title its GET / answered; the answer opens only with the request's key.
// Another account's request is the uniform not_found, and nothing of the
// machine's reaches it.
func TestAppDiscover(t *testing.T) {
	setup(t)
	sig := aliceFor(t).Signal()
	m := world.machines["b"]
	doc, k := AppDiscover(t, m)
	r, st, code := sig.Operation(m, doc)
	if r == nil || r.State != "succeeded" || r.Sealed == "" {
		t.Fatalf("app.discover: %+v (%d %s)", r, st, code)
	}
	sealed, err := protocol.DecodeBase64URL(r.Sealed)
	if err != nil {
		t.Fatal(err)
	}
	other, _ := ecdh.P256().GenerateKey(rand.Reader)
	if _, err := protocol.OpenDiscovery(other, doc.Key, sealed); err == nil {
		t.Fatal("SECURE: the answer opened with another key")
	}
	pt, err := protocol.OpenDiscovery(k, doc.Key, sealed)
	if err != nil {
		t.Fatal(err)
	}
	d, err := wire.DecodeAppDiscovery(pt)
	if err != nil {
		t.Fatalf("the answer (%d bytes) does not decode: %v", len(pt), err)
	}
	// The list itself is never logged: only the one entry this test owns.
	var found *wire.DiscoveredListener
	for i, l := range d.Listeners {
		if l.Port == 8082 {
			found = &d.Listeners[i]
		}
	}
	if found == nil || found.Foreign || found.Addr != "127.0.0.1" || found.Title != "lem e2e testapp" {
		t.Fatalf("8082: %+v (of %d listed)", found, len(d.Listeners))
	}

	b := NewBrowser(t, top)
	b.Login(bob)
	bsig := b.Signal()
	bdoc, _ := AppDiscover(t, m)
	if r, st, _ := bsig.Operation(m, bdoc); r != nil || st != http.StatusNotFound {
		t.Fatalf("SECURE: another account's app.discover on alice's machine: %+v %d", r, st)
	}
}
