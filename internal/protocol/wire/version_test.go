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
	"reflect"
	"strconv"
	"strings"
	"testing"
)

// reencode encodes a decoded message at the version its envelope carries.
func reencode(channel string, v any) ([]byte, error) {
	ver := Version
	rv := reflect.ValueOf(v)
	if rv.Kind() == reflect.Pointer {
		rv = rv.Elem()
	}
	if rv.Kind() == reflect.Struct {
		if f := rv.FieldByName("Envelope"); f.IsValid() {
			if e, ok := f.Interface().(Envelope); ok && e.V != 0 {
				ver = e.V
			}
		}
	}
	return EncodeV(channel, ver, v)
}

// Control versions (ADR-0010 §6.2): the handshake messages are frozen at
// 1; every other message carries the session's version; a member marked
// since 2 is refused at 1.
func TestControlVersions(t *testing.T) {
	id := Envelope{ID: "01JDX5Q0Z8K3M4N5P6R7S8T9AA"}
	hello := &HelloAck{Envelope: id, Proto: 2, ServerTime: 1, PolicyEpoch: 1, OriginSuffix: "u.lem.test"}
	b, err := EncodeV(ChanControl, VersionSharing, hello)
	if err != nil || !strings.Contains(string(b), `"v":1,`) {
		t.Fatalf("hello_ack at 2: %s %v", b, err)
	}
	revoke := &PolicyRevoke{Envelope: id, PermitIDs: []string{}, Grants: []string{"shr_01JDX5Q0Z8K3M4N5P6R7S8T9VS"}}
	if _, err := EncodeV(ChanControl, Version, revoke); err == nil {
		t.Fatal("SECURE: grants encoded at version 1")
	}
	b, err = EncodeV(ChanControl, VersionSharing, revoke)
	if err != nil || !strings.Contains(string(b), `"v":2,`) {
		t.Fatalf("policy.revoke at 2: %s %v", b, err)
	}
	v, err := Decode(ChanControl, "", b)
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckVersion(v, VersionSharing); err != nil {
		t.Fatalf("v2 on a v2 session: %v", err)
	}
	for _, negotiated := range []int{0, Version} {
		if err := CheckVersion(v, negotiated); err == nil {
			t.Errorf("SECURE: a v2 message on a session at %d", negotiated)
		}
	}
	// The same message without grants, at 1, is refused on a v2 session.
	b, _ = EncodeV(ChanControl, Version, &PolicyRevoke{Envelope: id, PermitIDs: []string{}})
	v, _ = Decode(ChanControl, "", b)
	if err := CheckVersion(v, VersionSharing); err == nil {
		t.Error("SECURE: a v1 message on a v2 session")
	}
	// Frozen messages are 1 on every session, and nothing else.
	for _, raw := range []string{
		`{"v":2,"type":"hello_ack","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","proto":2,"server_time":1,"policy_epoch":1,"origin_suffix":"u.lem.test"}`,
		`{"v":2,"type":"auth.challenge","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","challenge":"QAU1yLSIDYmiWkZgma3nGFna8hgWkP2avhKQPw6TpkU"}`,
	} {
		if _, err := Decode(ChanControl, "", []byte(raw)); err == nil {
			t.Errorf("SECURE: a frozen message at v 2: %s", raw)
		}
	}
	ack, _ := Decode(ChanControl, "", []byte(`{"v":1,"type":"hello_ack","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","proto":2,"server_time":1,"policy_epoch":1,"origin_suffix":"u.lem.test"}`))
	if err := CheckVersion(ack, VersionSharing); err != nil {
		t.Errorf("hello_ack on a v2 session: %v", err)
	}
	if _, err := Decode(ChanControl, "", []byte(`{"v":6,"type":"heartbeat","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","ts":1}`)); err == nil {
		t.Error("v 6 accepted")
	}
	// App discovery (v3): operation.result's sealed is refused below 3.
	sealed := strings.Repeat("A", 160)
	res := &OperationResult{Envelope: id, RequestID: "01JDX5Q0Z8K3M4N5P6R7S8T9AB", Key: "k", State: "succeeded", Sealed: sealed}
	for _, ver := range []int{Version, VersionSharing} {
		if _, err := EncodeV(ChanControl, ver, res); err == nil {
			t.Errorf("SECURE: sealed encoded at version %d", ver)
		}
		raw := `{"v":` + strconv.Itoa(ver) + `,"type":"operation.result","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","request_id":"01JDX5Q0Z8K3M4N5P6R7S8T9AB","key":"k","state":"succeeded","sealed":"` + sealed + `"}`
		if _, err := Decode(ChanControl, "", []byte(raw)); err == nil {
			t.Errorf("SECURE: sealed decoded at version %d", ver)
		}
	}
	if b, err := EncodeV(ChanControl, VersionDiscovery, res); err != nil || !strings.Contains(string(b), `"v":3,`) {
		t.Errorf("operation.result with sealed at 3: %s %v", b, err)
	}
}

// Sharing apps (v4, ADR-0013 §10.1): engines at 2 and 3 share an app
// without its controls (§3 F1), so an app share.grant and its repin exist
// only in a document for a version 4 session, and the inventory's held and
// app presence only in a version 4 message.
func TestAppSharingVersion(t *testing.T) {
	const (
		appID    = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VX"
		appShare = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9AP"
		termID   = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW"
		shareID  = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9VS"
	)
	guest := ShareGrantee{Kind: "user", Sub: "u_g"}
	appGrant := ShareGrant{Key: "k", Target: Ref{Kind: "app", ID: appID},
		Args: ShareGrantArgs{GrantID: appShare, Grantee: guest, Role: "app.user", NotAfter: 1}}
	repin := appGrant
	repin.Args.Repin = true
	termGrant := ShareGrant{Key: "k", Target: Ref{Kind: "terminal", ID: termID},
		Args: ShareGrantArgs{GrantID: shareID, Grantee: guest, Role: "terminal.viewer", NotAfter: 1}}

	for name, doc := range map[string]ShareGrant{"an app grant": appGrant, "a repin": repin} {
		raw, err := Encode(ChanOperation, &doc)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		for _, ver := range []int{Version, VersionSharing, VersionDiscovery} {
			if _, err := EncodeOperationAt(ver, &doc); err == nil {
				t.Errorf("SECURE: %s built for a version %d session", name, ver)
			}
			if _, err := DecodeOperationAt(raw, ver); err == nil {
				t.Errorf("SECURE: %s accepted on a version %d session", name, ver)
			}
		}
		b, err := EncodeOperationAt(VersionAppSharing, &doc)
		if err != nil || !bytes.Equal(b, raw) {
			t.Fatalf("%s at 4: %s %v", name, b, err)
		}
		v, err := DecodeOperationAt(b, VersionAppSharing)
		if err != nil {
			t.Fatalf("%s at 4: %v", name, err)
		}
		if got := v.(*ShareGrant); got.Args.Repin != doc.Args.Repin || got.Target != doc.Target {
			t.Errorf("%s at 4 decoded as %+v", name, got)
		}
	}

	// A terminal grant from version 2 on, as before; never at 1.
	if _, err := EncodeOperationAt(Version, &termGrant); err == nil {
		t.Error("SECURE: share.grant built for a version 1 session")
	}
	for ver := VersionSharing; ver <= MaxVersion; ver++ {
		if _, err := EncodeOperationAt(ver, &termGrant); err != nil {
			t.Errorf("a terminal grant at %d: %v", ver, err)
		}
	}
	// repin is an app grant's only: it never re-pins (or widens) a terminal
	// share, and the role goes with the target's kind.
	termRepin := termGrant
	termRepin.Args.Repin = true
	mixed := termGrant
	mixed.Args.Role = "app.user"
	for name, doc := range map[string]ShareGrant{"repin on a terminal": termRepin, "app.user on a terminal": mixed} {
		if _, err := Encode(ChanOperation, &doc); err == nil {
			t.Errorf("SECURE: %s encoded", name)
		}
	}
	raw, _ := Encode(ChanOperation, &termGrant)
	for _, ver := range []int{0, MaxVersion + 1} {
		if _, err := ValidateOperationAt(raw, ver); err == nil {
			t.Errorf("an operation document checked at version %d", ver)
		}
	}

	// held and app presence: version 4 members only.
	id := Envelope{ID: "01JDX5Q0Z8K3M4N5P6R7S8T9AA"}
	held := &InventorySnapshot{Envelope: id, StateID: "AAAAAAAAAAAAAAAAAAAAAA", Seq: 1, Resources: []InventoryItem{},
		Grants: []ShareItem{{ID: appShare, Resource: appID, Grantee: guest, Role: "app.user", NotAfter: 1, Held: HeldListenerChanged}}}
	use := &InventorySnapshot{Envelope: id, StateID: "AAAAAAAAAAAAAAAAAAAAAA", Seq: 1, Resources: []InventoryItem{},
		AttachedBy: []Attachment{{Resource: appID, Sub: "u_g", Mode: ModeUse}}}
	for name, m := range map[string]*InventorySnapshot{"held": held, "app presence": use} {
		for _, ver := range []int{VersionSharing, VersionDiscovery} {
			if _, err := EncodeV(ChanControl, ver, m); err == nil {
				t.Errorf("%s encoded at version %d", name, ver)
			}
		}
		b, err := EncodeV(ChanControl, VersionAppSharing, m)
		if err != nil || !strings.Contains(string(b), `"v":4,`) {
			t.Fatalf("%s at 4: %s %v", name, b, err)
		}
		v, err := Decode(ChanControl, "", b)
		if err != nil {
			t.Fatal(err)
		}
		if err := CheckVersion(v, VersionAppSharing); err != nil {
			t.Errorf("%s on a version 4 session: %v", name, err)
		}
		if err := CheckVersion(v, VersionDiscovery); err == nil {
			t.Errorf("%s: a version 4 message on a version 3 session", name)
		}
	}
	// An app grant without held is still a version 2 and 3 report, as an
	// engine of F1 sends it: unchanged, so the CP can see it and revoke it.
	held.Grants[0].Held = ""
	if _, err := EncodeV(ChanControl, VersionDiscovery, held); err != nil {
		t.Errorf("an app grant reported at 3: %v", err)
	}
}
