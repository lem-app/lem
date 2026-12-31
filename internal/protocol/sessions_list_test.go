// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/ecdh"
	"crypto/rand"
	"slices"
	"testing"
	"time"
)

const appRes = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VX"

func (g *guestFixture) listClaims() ConnectionClaims {
	c := g.base
	c.Resource, c.Action = c.MachineID(), ActSessionsList
	return c
}

// Only the owner's own permit for this very machine lists its sessions, and the act is no key to
// a terminal, an app or another machine.
func TestSessionsListPermitIsTheOwnersOfThisMachine(t *testing.T) {
	g := newGuestFixture(t)
	l := g.connectAs(t, g.listClaims())
	want := Scope{Resource: Ref{Kind: KindMachine, ID: g.base.MachineID()}, Actions: []Action{ActSessionsList}}
	if gr, live := l.Grant(); !live || gr.Via != "" || len(gr.Scopes) != 1 || gr.Scopes[0].Resource != want.Resource || !slices.Equal(gr.Scopes[0].Actions, want.Actions) {
		t.Fatalf("the owner's grant: %+v %v", gr, live)
	}
	guest := func(c *ConnectionClaims) { c.Subject, c.Version, c.Grant = guestSub, PermitVersionGuest, shareA }
	for name, c := range map[string]struct {
		mut  func(*ConnectionClaims)
		want Reason
	}{
		"a share's":                 {guest, ReasonScope},
		"another account's":         {func(c *ConnectionClaims) { c.Subject = otherSub }, ReasonPrincipal},
		"another tenant's":          {func(c *ConnectionClaims) { c.Tenant = "t_01JDX5Q0Z8K3M4N5P6R7S8T9XX" }, ReasonBinding},
		"the owner's by a share":    {func(c *ConnectionClaims) { c.Version, c.Grant = PermitVersionGuest, shareA }, ReasonScope},
		"another machine's":         {func(c *ConnectionClaims) { c.Audience, c.Resource = AudiencePrefix+"m_other", "m_other" }, ReasonBinding},
		"another machine under aud": {func(c *ConnectionClaims) { c.Resource = "m_other" }, ReasonScope},
		"a terminal":                {func(c *ConnectionClaims) { c.Resource = g.trm.ID }, ReasonScope},
		"an app":                    {func(c *ConnectionClaims) { c.Resource = appRes }, ReasonScope},
		"attach to the machine":     {func(c *ConnectionClaims) { c.Action = ActTerminalAttach }, ReasonScope},
		"open the machine":          {func(c *ConnectionClaims) { c.Action = ActAppOpen }, ReasonScope},
	} {
		for _, role := range []Role{RoleTerminalViewer, RoleTerminalTypist, RoleAppUser} {
			g.setShare(role, time.Hour)
			cl := g.listClaims()
			c.mut(&cl)
			if _, err := g.verify(t, cl); reasonOf(err) != string(c.want) {
				t.Errorf("%s, share %s: %v, want %s", name, role, err, c.want)
			}
		}
	}
	c := g.listClaims()
	guest(&c)
	if _, err := SignConnectionPermit(c, g.now, g.kid, g.key); err == nil {
		t.Error("a guest's list permit minted")
	}
}

func TestSessionsListPermitIsUsedOnceAndEnds(t *testing.T) {
	g := newGuestFixture(t)
	bind := func(c ConnectionClaims) ConnBinding { return ConnBinding{CID: c.CID} }
	refused := func(what string, c ConnectionClaims, want Reason) {
		t.Helper()
		tok, err := signJWS(TypConnection, g.kid, g.key, c)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := g.h.v.VerifyConnection([]byte(tok), bind(c)); reasonOf(err) != string(want) {
			t.Errorf("%s: %v, want %s", what, err, want)
		}
	}
	id := func() string {
		b := make([]byte, 16)
		_, _ = rand.Read(b)
		return EncodeBase64URL(b)
	}
	c := g.listClaims()
	c.PermitClaims.setTimes(g.now, ConnPermitLifetime)
	tok, err := signJWS(TypConnection, g.kid, g.key, c)
	if err != nil {
		t.Fatal(err)
	}
	l, err := g.h.v.VerifyConnection([]byte(tok), bind(c))
	if err != nil {
		t.Fatal(err)
	}
	refused("the same permit again", c, ReasonReplay)
	otherCID, otherJTI := c, c
	otherCID.CID, otherJTI.PermitID = id(), id()
	refused("its jti for another connection", otherCID, ReasonReplay)
	refused("its cid under another permit", otherJTI, ReasonReplay)

	fresh := func(at time.Time, life time.Duration) ConnectionClaims {
		c := g.listClaims()
		c.PermitID, c.CID = id(), id()
		c.PermitClaims.setTimes(at, life)
		return c
	}
	refused("an expired one", fresh(g.now.Add(-ConnPermitLifetime-ClockTolerance), ConnPermitLifetime), ReasonTime)
	refused("one that lasts too long", fresh(g.now, MaxConnPermitLifetime+time.Second), ReasonTime)

	if err := l.AcceptAnswer(answerSDP([32]byte{1}), nil); err == nil {
		t.Error("another browser's certificate was taken")
	}

	l = g.connectAs(t, g.listClaims())
	g.h.policy.max++
	g.h.v.PolicyChanged()
	if !isClosed(l.Done()) {
		t.Error("an open list outlived a sign-out")
	}
	refused("one from before the sign-out", fresh(g.now, ConnPermitLifetime), ReasonEpoch)
}

// The act runs nothing: the machine's operations, its secret and its lock are asked under permits
// of another type, and that type has no such act.
func TestSessionsListPermitRunsNothing(t *testing.T) {
	g, o := newGuestFixture(t), newOpFixture(t)
	req := o.seal(t, o.createDoc("K", "/tmp"))
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	epk := priv.PublicKey().Bytes()
	ask := append(slices.Clone(epk), 0, 0, 0, 0)
	list := func() []byte { return g.sign(t, g.listClaims()) }
	as := func(rh [32]byte) []byte {
		c := OperationClaims{PermitClaims: g.listClaims().PermitClaims, OpKey: "K", RequestHash: EncodeBase64URL(rh[:])}
		c.PermitClaims.setTimes(o.now, OpPermitLifetime)
		b := make([]byte, 16)
		_, _ = rand.Read(b)
		c.PermitID = EncodeBase64URL(b)
		if _, err := SignOperationPermit(c, o.now, g.kid, g.key); err == nil {
			t.Error("an operation permit with the act minted")
		}
		tok, err := signJWS(TypOperation, g.kid, g.key, c)
		if err != nil {
			t.Fatal(err)
		}
		return []byte(tok)
	}
	for name, c := range map[string]struct {
		send func(permit []byte) error
		hash [32]byte
	}{
		"an operation": {func(p []byte) error { _, err := o.h.v.VerifyOperationRequest(p, req); return err }, RequestHash(req)},
		"the secret":   {func(p []byte) error { return o.h.v.VerifySecretRequest(p, epk) }, SecretRequestHash(epk)},
		"the lock":     {func(p []byte) error { _, err := o.h.v.VerifyLockRequest(p, ask); return err }, LockRequestHash(ask)},
	} {
		if err := c.send(list()); reasonOf(err) != string(ReasonHeader) {
			t.Errorf("%s under the list's permit: %v", name, err)
		}
		if err := c.send(as(c.hash)); reasonOf(err) != string(ReasonScope) {
			t.Errorf("%s under an operation permit with the act: %v", name, err)
		}
	}
	op := as(RequestHash(req))
	if _, err := o.h.v.VerifyConnection(op, ConnBinding{CID: g.base.CID}); reasonOf(err) != string(ReasonHeader) {
		t.Errorf("a connection under an operation permit: %v", err)
	}
}
