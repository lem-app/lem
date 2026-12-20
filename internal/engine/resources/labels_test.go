// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func labelsKeyArgs(t *testing.T) (*ecdh.PrivateKey, string) {
	t.Helper()
	return discoverArgs(t)
}

// The owner's browser opens the answer with the request's private key; nobody else can.
func TestLabelsKeyToTheOwner(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	k, args := labelsKeyArgs(t)
	o := e.op("lk-1", resource.OpLabelsKey, machine, args)
	if o.State != resource.OpSucceeded || o.Sealed == "" || o.OpID != "" {
		t.Fatalf("labels.key: %+v %v", o, o.Error)
	}
	sealed, _ := protocol.DecodeBase64URL(o.Sealed)
	if bytes.Contains(sealed, testLabelsKey) {
		t.Fatal("the labels key travels in plain")
	}
	got, err := protocol.OpenLabelsKey(k, "lk-1", sealed)
	if err != nil || !bytes.Equal(got, testLabelsKey) {
		t.Fatalf("open: %v", err)
	}
	other, _ := ecdh.P256().GenerateKey(rand.Reader)
	if _, err := protocol.OpenLabelsKey(other, "lk-1", sealed); err == nil {
		t.Fatal("the answer opened without the reply key")
	}
	if len(e.m.cfg.Store.Snapshot().Operations) != 0 {
		t.Fatal("labels.key recorded an operation")
	}
}

// Guests are the people the key must never reach: a viewer, a typist, an app's user, or any
// grant that is not an operation permit for this machine's owner.
func TestLabelsKeyRefused(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("shell")
	_, args := labelsKeyArgs(t)
	refused := func(name string, g protocol.Grant) {
		t.Helper()
		o := e.apply(g, randomID(), resource.OpLabelsKey, machine, args)
		if o.State != resource.OpFailed || o.Error == nil || o.Error.Code != resource.ErrNotFound || o.Sealed != "" {
			t.Errorf("%s: %+v %v", name, o, o.Error)
		}
	}
	for _, role := range []protocol.Role{protocol.RoleTerminalViewer, protocol.RoleTerminalTypist} {
		shareID := "shr_01JDX5Q0Z8K3M4N5P6R7S8T9V" + map[protocol.Role]string{protocol.RoleTerminalViewer: "A", protocol.RoleTerminalTypist: "B"}[role]
		if o := e.grantShare(shareID, id, guest.Subject, role, time.Hour, ""); o.State != resource.OpSucceeded {
			t.Fatalf("share: %+v", o)
		}
		for _, act := range []protocol.Action{protocol.ActLabelsKey, protocol.ActTerminalAttach, protocol.ActTerminalView} {
			g := e.grant(machine, act)
			g.Principal, g.Via = guest, shareID
			refused(string(role)+" under "+string(act), g)
		}
	}
	g := e.grant(machine, protocol.ActLabelsKey)
	g.Principal.Subject = "someone-else"
	refused("another user", g)
	refused("a permit for another action", e.grant(machine, protocol.ActAppDiscover))
	refused("a permit for a terminal", e.grant(trm(id), protocol.ActLabelsKey))
	g = e.grant(machine, protocol.ActLabelsKey)
	g.Machine = "m_other"
	refused("a permit for another machine", g)

	raw, req := plainDoc(t, "lk-old", resource.OpLabelsKey, machine, args)
	if o := e.m.applyOperation(context.Background(), e.grant(machine, protocol.ActLabelsKey), raw, req, wire.VersionAgentView, nil); o.State != resource.OpFailed || o.Sealed != "" {
		t.Errorf("on a session below 8: %+v", o)
	}
}

// The verifier: only an operation permit for the owner, on a session that negotiated labels.
func TestLabelsKeyThroughTheVerifier(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	ve := newVerifier(t, e)
	_, args := labelsKeyArgs(t)
	raw, _ := plainDoc(t, "K", resource.OpLabelsKey, machine, args)
	vop, err := ve.v.VerifyOperationRequest(ve.permit(t, randomID(), "K", protocol.ActLabelsKey, machineID, raw, 0), raw)
	if err != nil {
		t.Fatal(err)
	}
	if o := e.m.ApplyOperation(context.Background(), vop, wire.MaxVersion, nil); o.State != resource.OpSucceeded {
		t.Fatalf("the owner: %+v", o)
	}
	ve.v.SetSession(protocol.Session{Anchors: ve.anchors, CPTime: protocol.NewCPTime(e.now(), 0), Sharing: true, Discovery: true})
	if _, err := ve.v.VerifyOperationRequest(ve.permit(t, randomID(), "K", protocol.ActLabelsKey, machineID, raw, 0), raw); err == nil {
		t.Fatal("labels.key admitted on a session that did not negotiate labels")
	}
}

// A control plane that changes or moves sealed arguments is refused, and nothing is created.
func TestSealedArgsTamperRefused(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("shell")
	before := len(e.m.cfg.Store.Snapshot().Resources)
	good := sealTestArgs(t, "k-t", resource.OpTerminalCreate, machine, termArgs("payroll"))
	var m map[string]any
	_ = json.Unmarshal([]byte(good), &m)
	b, _ := protocol.DecodeBase64URL(m["sealed"].(string))
	b[len(b)/2] ^= 1
	m["sealed"] = protocol.EncodeBase64URL(b)
	altered, _ := json.Marshal(m)
	if o := e.apply(e.grant(machine, protocol.ActTerminalCreate), "k-t", resource.OpTerminalCreate, machine, string(altered)); o.State != resource.OpFailed ||
		o.Error.Code != resource.ErrInvalidArgument || o.Error.Message != "the sealed name does not open" {
		t.Fatalf("altered: %+v %v", o, o.Error)
	}
	// A rename's arguments for one terminal replayed onto another.
	other := e.createTerminal("other")
	moved := sealTestArgs(t, "k-r", resource.OpTerminalRename, trm(id), renameArgs("evil"))
	raw, req := plainDoc(t, "k-r", resource.OpTerminalRename, trm(other), moved)
	if o := e.m.applyOperation(context.Background(), e.grant(trm(other), protocol.ActTerminalRename), raw, req, wire.MaxVersion, nil); o.State != resource.OpFailed ||
		o.Error.Code != resource.ErrInvalidArgument {
		t.Fatalf("moved: %+v %v", o, o.Error)
	}
	if e.row(other).Label != "other" || e.row(id).Label != "shell" || len(e.m.cfg.Store.Snapshot().Resources) != before+1 {
		t.Fatal("a refused operation changed something")
	}
}

// From 8 a label in plain is refused: a page that would show it to the control plane fails
// instead. Below 8 it is what the engine takes, and sealed is refused.
func TestLabelsPlainOrSealedByVersion(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	raw, req := plainDoc(t, "p-8", resource.OpTerminalCreate, machine, termArgs("plain"))
	if o := e.m.applyOperation(context.Background(), e.grant(machine, protocol.ActTerminalCreate), raw, req, wire.VersionLabels, nil); o.State != resource.OpFailed ||
		o.Error.Code != resource.ErrInvalidArgument {
		t.Fatalf("plain at 8: %+v %v", o, o.Error)
	}
	raw, req = plainDoc(t, "p-7", resource.OpTerminalCreate, machine, termArgs("plain"))
	if o := e.m.applyOperation(context.Background(), e.grant(machine, protocol.ActTerminalCreate), raw, req, wire.VersionAgentView, nil); o.State != resource.OpSucceeded {
		t.Fatalf("plain at 7: %+v %v", o, o.Error)
	}
	raw, req = doc(t, "s-7", resource.OpTerminalCreate, machine, termArgs("sealed"))
	if o := e.m.applyOperation(context.Background(), e.grant(machine, protocol.ActTerminalCreate), raw, req, wire.VersionAgentView, nil); o.State != resource.OpFailed {
		t.Fatalf("sealed at 7: %+v", o)
	}
	raw, req = doc(t, "s-8", resource.OpTerminalCreate, machine, `{"label":"sealed","cols":80,"rows":24,"cwd":"/tmp"}`)
	o := e.m.applyOperation(context.Background(), e.grant(machine, protocol.ActTerminalCreate), raw, req, wire.VersionLabels, nil)
	if o.State != resource.OpSucceeded || e.row(o.Target.ID).Label != "sealed" || e.row(o.Target.ID).Terminal.Spec.Cwd != "/tmp" {
		t.Fatalf("sealed at 8: %+v %v", o, o.Error)
	}
	if bytes.Contains(raw, []byte("/tmp")) || bytes.Contains(raw, []byte(`"sealed","cols"`)) {
		t.Fatal("the cwd travelled in plain")
	}
}

// name_taken's message is relayed by the control plane: it must not carry the name.
func TestNameTakenNamesNothing(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.createTerminal("zq-payroll")
	o := e.op(randomID(), resource.OpTerminalCreate, machine, termArgs("zq-payroll"))
	if o.Error == nil || o.Error.Code != resource.ErrNameTaken || strings.Contains(o.Error.Message, "zq-payroll") {
		t.Fatalf("%+v %v", o, o.Error)
	}
}
