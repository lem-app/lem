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
	"crypto/ed25519"
	"crypto/rand"
	"testing"
	"time"
)

// opHost is a verifier with one anchor and a programmable Replay hook.
type opHost struct {
	v      *PermitVerifier
	key    ed25519.PrivateKey
	now    time.Time
	owner  Principal
	exists map[Ref]bool
	named  map[Ref]bool // VerifierConfig.Named, when newNamedOpHost made it
	calls  int
}

func newOpHost(t *testing.T, replay func(*opHost) OperationReplay) *opHost {
	t.Helper()
	return newHost(t, replay, false)
}

// newNamedOpHost also sets VerifierConfig.Named, answered from h.named.
func newNamedOpHost(t *testing.T) *opHost {
	t.Helper()
	return newHost(t, nil, true)
}

func newHost(t *testing.T, replay func(*opHost) OperationReplay, named bool) *opHost {
	t.Helper()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	h := &opHost{key: priv, now: time.Unix(1_800_000_000, 0), exists: map[Ref]bool{}, named: map[Ref]bool{},
		owner: Principal{Issuer: "https://cp.example", Subject: "u_owner", Tenant: "t_1"}}
	cfg := VerifierConfig{
		CPOrigin: h.owner.Issuer, MachineID: "m_1", KeyVersion: 1, Owner: h.owner,
		Policy: &fakePolicy{revoked: map[string]bool{}}, Resources: func(r Ref) bool { return h.exists[r] },
		Clock: &fakeClock{},
	}
	if replay != nil {
		cfg.Replay = replay(h)
	}
	if named {
		cfg.Named = func(r Ref) bool { return h.named[r] }
	}
	v, err := NewPermitVerifier(cfg)
	if err != nil {
		t.Fatal(err)
	}
	set, err := NewAnchorSet(map[string][]byte{"k": pub})
	if err != nil {
		t.Fatal(err)
	}
	v.SetSession(Session{Anchors: set, CPTime: NewCPTime(h.now, 0)})
	h.v = v
	return h
}

func (h *opHost) permit(t *testing.T, opk, res string, act Action, request []byte) []byte {
	t.Helper()
	var jti [16]byte
	_, _ = rand.Read(jti[:])
	rqh := RequestHash(request)
	c := OperationClaims{
		PermitClaims: PermitClaims{Issuer: h.owner.Issuer, Audience: AudiencePrefix + "m_1", Subject: h.owner.Subject,
			Tenant: h.owner.Tenant, PermitID: EncodeBase64URL(jti[:]), IssuedAt: h.now.Unix(), NotBefore: h.now.Unix(),
			Expires: h.now.Unix() + 60, KeyVersion: 1, Resource: res, Action: act, Version: 1},
		OpKey: opk, RequestHash: EncodeBase64URL(rqh[:]),
	}
	p, err := SignOperationPermit(c, h.now, "k", h.key)
	if err != nil {
		t.Fatal(err)
	}
	return []byte(p)
}

const stopped = "trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"

var stopReq = []byte(`{"key":"K","kind":"terminal.stop","target":{"kind":"terminal","id":"` + stopped + `"},"args":{}}`)

// The values a consumer can require are made only by the verifier: a
// zero VerifiedOperation is not valid, and a nil or zero ConnectionLease
// grants nothing and is already done.
func TestSealedValues(t *testing.T) {
	if (VerifiedOperation{}).Valid() {
		t.Fatal("zero VerifiedOperation is valid")
	}
	for _, l := range []*ConnectionLease{nil, {}} {
		if _, ok := l.Grant(); ok {
			t.Fatal("a lease the verifier did not make grants")
		}
		select {
		case <-l.Done():
		default:
			t.Fatal("a lease the verifier did not make is not done")
		}
	}
	h := newOpHost(t, nil)
	h.exists[Ref{Kind: KindTerminal, ID: stopped}] = true
	op, err := h.v.VerifyOperationRequest(h.permit(t, "K", stopped, ActTerminalStop, stopReq), stopReq)
	if err != nil || !op.Valid() || string(op.Request()) != string(stopReq) || op.Document().Key != "K" || op.Grant().Principal != h.owner {
		t.Fatalf("verified operation: %+v %v", op, err)
	}
	op.Request()[0] = 'x'
	op.Grant().Scopes[0].Actions[0] = "app.delete"
	if op.Request()[0] != '{' || op.Grant().Scopes[0].Actions[0] != ActTerminalStop {
		t.Fatal("VerifiedOperation is mutable through its accessors")
	}
	if _, err := h.v.VerifyOperationRequest(h.permit(t, "K", stopped, ActTerminalStop, stopReq), []byte(`{}`)); err == nil {
		t.Fatal("mismatched bytes verified")
	}
}

// A resend of a finished terminal.stop on a resource that no longer
// exists passes item 8 only through Replay, and only as an exact replay.
func TestOperationReplay(t *testing.T) {
	ref := Ref{Kind: KindTerminal, ID: stopped}
	want := RequestHash(stopReq)

	none := newOpHost(t, nil)
	if _, _, err := none.v.ForOperationRequest(none.permit(t, "K", stopped, ActTerminalStop, stopReq), stopReq); reasonOf(err) != string(ReasonResource) {
		t.Fatalf("no Replay hook: %v", err)
	}

	h := newOpHost(t, func(h *opHost) OperationReplay {
		return func(p Principal, opk string, rqh [32]byte, res Ref) bool {
			h.calls++
			return p == h.owner && opk == "K" && rqh == want && res == ref
		}
	})
	if _, d, err := h.v.ForOperationRequest(h.permit(t, "K", stopped, ActTerminalStop, stopReq), stopReq); err != nil || d.Key != "K" {
		t.Fatalf("exact replay refused: %v", err)
	}
	other := []byte(`{"key":"K","kind":"terminal.stop","target":{"kind":"terminal","id":"` + stopped + `"},"args":{} }`)
	if _, _, err := h.v.ForOperationRequest(h.permit(t, "K", stopped, ActTerminalStop, other), other); reasonOf(err) != string(ReasonResource) {
		t.Fatalf("other bytes under the same key passed: %v", err)
	}
	h.exists[ref] = true
	calls := h.calls
	if _, _, err := h.v.ForOperationRequest(h.permit(t, "K", stopped, ActTerminalStop, stopReq), stopReq); err != nil {
		t.Fatal(err)
	}
	if h.calls != calls {
		t.Fatal("Replay consulted for an existing resource")
	}
}

// SECURE: VerifierConfig.Named widens item 8 for terminal.rename and
// app.rename only. A resource that holds a name but is not active (a
// stopped terminal; an app the engine has stopped serving) still refuses
// terminal.stop and app.delete with ReasonResource, while its rename
// passes.
func TestNamedOnlyForRenames(t *testing.T) {
	const appID = "app_01ARZ3NDEKTSV4RRFFQ69G5FAV"
	h := newNamedOpHost(t)
	h.named[Ref{Kind: KindTerminal, ID: stopped}] = true
	h.named[Ref{Kind: KindApp, ID: appID}] = true
	doc := func(kind, kindRef, id, args string) []byte {
		return []byte(`{"key":"K","kind":"` + kind + `","target":{"kind":"` + kindRef + `","id":"` + id + `"},"args":` + args + `}`)
	}
	for _, c := range []struct {
		act      Action
		id, kind string
		args     string
		want     string
	}{
		{ActTerminalStop, stopped, "terminal", `{}`, string(ReasonResource)},
		{ActAppDelete, appID, "app", `{}`, string(ReasonResource)},
		{ActTerminalRename, stopped, "terminal", `{"label":"build"}`, "accepted"},
		{ActAppRename, appID, "app", `{"label":"web"}`, "accepted"},
	} {
		req := doc(string(c.act), c.kind, c.id, c.args)
		_, err := h.v.VerifyOperationRequest(h.permit(t, "K", c.id, c.act, req), req)
		if got := reasonOf(err); got != c.want {
			t.Fatalf("SECURE: %s on a named, inactive %s: %s, want %s", c.act, c.kind, got, c.want)
		}
	}
}
