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
	if _, err := Decode(ChanControl, "", []byte(`{"v":4,"type":"heartbeat","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","ts":1}`)); err == nil {
		t.Error("v 4 accepted")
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
