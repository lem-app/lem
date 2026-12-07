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

package state

import (
	"bytes"
	"encoding/base64"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// An app share (ADR-0013) is schema 3 and always carries its program pin;
// a terminal share never does. A file that breaks either rule, or an app
// share's pin in a schema-2 file, loses that share on load: an app share
// is never served unpinned.
func TestAppShareSchema(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Millisecond)
	appRef := resource.Ref{Kind: resource.KindApp, ID: resource.NewID(resource.PrefixApp, now)}
	trmRef := resource.Ref{Kind: resource.KindTerminal, ID: resource.NewID(resource.PrefixTerminal, now)}
	pin := &ProgramPin{State: PinProgram, Salt: base64.RawURLEncoding.EncodeToString(make([]byte, 16)),
		Hash: base64.RawURLEncoding.EncodeToString(make([]byte, 32))}
	share := func(id string, ref resource.Ref, role protocol.Role, p *ProgramPin) Share {
		return Share{ID: id, Resource: ref, Grantee: "u_guest", Role: role, NotAfter: now.Add(time.Hour), OpID: "op", CreatedAt: now, Program: p}
	}
	const (
		s1 = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1"
		s2 = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9S2"
	)
	encode := func(shares ...Share) []byte {
		st := Fresh()
		st.Shares = shares
		b, err := st.Marshal()
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	decode := func(b []byte) *State {
		st, _, err := Decode(b)
		if err != nil {
			t.Fatalf("decode: %v", err)
		}
		return st
	}

	b := encode(share(s1, appRef, protocol.RoleAppUser, pin), share(s2, trmRef, protocol.RoleTerminalViewer, nil))
	if !bytes.Contains(b, []byte(`"schema": 3`)) {
		t.Fatalf("an app share's state is not schema 3: %s", b)
	}
	if st := decode(b); len(st.Shares) != 2 || st.Shares[0].Program == nil || *st.Shares[0].Program != *pin {
		t.Fatalf("round trip: %+v", st.Shares)
	}
	if b := encode(share(s2, trmRef, protocol.RoleTerminalViewer, nil)); !bytes.Contains(b, []byte(`"schema": 2`)) {
		t.Fatalf("terminal shares alone: %s", b)
	}
	// The same file as schema 2 (what an engine before app sharing reads):
	// the app share's pin is not schema 2's, so the share is dropped.
	if st := decode(bytes.Replace(b, []byte(`"schema": 3`), []byte(`"schema": 2`), 1)); len(st.Shares) != 1 {
		t.Fatalf("SECURE: a schema-2 file's pinned app share was kept: %+v", st.Shares)
	}
	for name, s := range map[string]Share{
		"an app share without a pin": share(s1, appRef, protocol.RoleAppUser, nil),
		"a terminal share with one":  share(s1, trmRef, protocol.RoleTerminalViewer, pin),
		"a pin without its hash":     share(s1, appRef, protocol.RoleAppUser, &ProgramPin{State: PinProgram, Salt: pin.Salt}),
		"a pin of no state":          share(s1, appRef, protocol.RoleAppUser, &ProgramPin{State: "maybe"}),
		"a pending pin":              share(s1, appRef, protocol.RoleAppUser, &ProgramPin{State: "pending"}),
	} {
		raw := encode(s)
		raw = bytes.Replace(raw, []byte(`"schema": 2`), []byte(`"schema": 3`), 1)
		if st := decode(raw); len(st.Shares) != 0 {
			t.Fatalf("SECURE: %s was kept: %+v", name, st.Shares)
		}
	}
	for _, p := range []*ProgramPin{{State: PinUID}} {
		if st := decode(encode(share(s1, appRef, protocol.RoleAppUser, p))); len(st.Shares) != 1 {
			t.Fatalf("a %s pin was dropped", p.State)
		}
	}
}
