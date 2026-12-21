// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"bytes"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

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

// Handshake messages are frozen at 1; a member marked since 2 is refused at 1.
func TestControlVersions(t *testing.T) {
	id := Envelope{ID: "01JDX5Q0Z8K3M4N5P6R7S8T9AA"}
	hello := &HelloAck{Envelope: id, Proto: 2, ServerTime: 1, PolicyEpoch: 1, OriginSuffix: "u.lem.test"}
	b, err := EncodeV(ChanControl, VersionSharing, hello)
	if err != nil || !strings.Contains(string(b), `"v":1,`) {
		t.Fatalf("hello_ack at 2: %s %v", b, err)
	}
	revoke := &PolicyRevoke{Envelope: id, PermitIDs: []string{}, Grants: []string{"shr_01JDX5Q0Z8K3M4N5P6R7S8T9VS"}}
	if _, err := EncodeV(ChanControl, Version, revoke); err == nil {
		t.Fatal("grants encoded at version 1")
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
			t.Errorf("a v2 message on a session at %d", negotiated)
		}
	}
	// The same message without grants, at 1, is refused on a v2 session.
	b, _ = EncodeV(ChanControl, Version, &PolicyRevoke{Envelope: id, PermitIDs: []string{}})
	v, _ = Decode(ChanControl, "", b)
	if err := CheckVersion(v, VersionSharing); err == nil {
		t.Error("a v1 message on a v2 session")
	}
	for _, raw := range []string{
		`{"v":2,"type":"hello_ack","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","proto":2,"server_time":1,"policy_epoch":1,"origin_suffix":"u.lem.test"}`,
		`{"v":2,"type":"auth.challenge","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","challenge":"QAU1yLSIDYmiWkZgma3nGFna8hgWkP2avhKQPw6TpkU"}`,
	} {
		if _, err := Decode(ChanControl, "", []byte(raw)); err == nil {
			t.Errorf("a frozen message at v 2: %s", raw)
		}
	}
	ack, _ := Decode(ChanControl, "", []byte(`{"v":1,"type":"hello_ack","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","proto":2,"server_time":1,"policy_epoch":1,"origin_suffix":"u.lem.test"}`))
	if err := CheckVersion(ack, VersionSharing); err != nil {
		t.Errorf("hello_ack on a v2 session: %v", err)
	}
	past := fmt.Sprintf(`{"v":%d,"type":"heartbeat","id":"01JDX5Q0Z8K3M4N5P6R7S8T9AA","ts":1}`, MaxVersion+1)
	if _, err := Decode(ChanControl, "", []byte(past)); err == nil {
		t.Errorf("v %d accepted", MaxVersion+1)
	}
	// A reply is sealed at the sealed size, or not sealed at all.
	sig := strings.Repeat("A", 86)
	for _, n := range []int{160, 43727, 43729} {
		res := &OperationResult{Envelope: id, RequestID: "01JDX5Q0Z8K3M4N5P6R7S8T9AB", Sealed: strings.Repeat("A", n), Sig: sig}
		if _, err := EncodeV(ChanControl, VersionOperate, res); err == nil {
			t.Errorf("a sealed reply of %d characters encoded", n)
		}
	}
	res := &OperationResult{Envelope: id, RequestID: "01JDX5Q0Z8K3M4N5P6R7S8T9AB", Sealed: strings.Repeat("A", 43728), Sig: sig}
	if b, err := EncodeV(ChanControl, VersionOperate, res); err != nil || !strings.Contains(string(b), `"v":9,`) {
		t.Errorf("operation.result sealed at 9: %v", err)
	}
	res.State = "succeeded"
	if _, err := EncodeV(ChanControl, VersionOperate, res); err == nil {
		t.Error("a reply both sealed and in the clear encoded")
	}
}

// Engines at 2 and 3 share an app without its controls, so an app grant, its
// repin, held and app presence exist only at version 4.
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
				t.Errorf("%s built for a version %d session", name, ver)
			}
			if _, err := DecodeOperationAt(raw, ver); err == nil {
				t.Errorf("%s accepted on a version %d session", name, ver)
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

	if _, err := EncodeOperationAt(Version, &termGrant); err == nil {
		t.Error("share.grant built for a version 1 session")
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
			t.Errorf("%s encoded", name)
		}
	}
	raw, _ := Encode(ChanOperation, &termGrant)
	for _, ver := range []int{0, MaxVersion + 1} {
		if _, err := ValidateOperationAt(raw, ver); err == nil {
			t.Errorf("an operation document checked at version %d", ver)
		}
	}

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
	// As an engine from before app sharing sends it: unchanged, so the CP can see
	// it and revoke it.
	held.Grants[0].Held = ""
	if _, err := EncodeV(ChanControl, VersionDiscovery, held); err != nil {
		t.Errorf("an app grant reported at 3: %v", err)
	}
}
