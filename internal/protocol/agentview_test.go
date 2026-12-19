// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"crypto/ed25519"
	"testing"
	"time"
)

func TestAgentViewClaim(t *testing.T) {
	g := newGuestFixture(t)
	if gr, live := g.connectAs(t, g.base).Grant(); !live || gr.AgentView {
		t.Fatalf("without the claim: %+v %v", gr, live)
	}
	on := g.base
	on.AgentView = true
	if gr, live := g.connectAs(t, on).Grant(); !live || !gr.AgentView {
		t.Fatalf("with the claim: %+v %v", gr, live)
	}

	// The claim put into a permit the control plane signed without it.
	parts := bytes.Split(g.sign(t, g.base), []byte{'.'})
	payload, err := DecodeBase64URL(string(parts[1]))
	if err != nil {
		t.Fatal(err)
	}
	payload = append(bytes.TrimSuffix(payload, []byte{'}'}), `,"agv":true}`...)
	parts[1] = []byte(EncodeBase64URL(payload))
	_, err = g.h.v.VerifyConnection(bytes.Join(parts, []byte{'.'}), ConnBinding{CID: g.base.CID})
	if reasonOf(err) != string(ReasonSignature) {
		t.Errorf("a claim added after signing: %v", reasonOf(err))
	}
	// Signed, by another key under the right kid.
	key := g.key
	g.key = ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32))
	if _, err := g.verify(t, on); reasonOf(err) != string(ReasonSignature) {
		t.Errorf("a claim signed by another key: %v", reasonOf(err))
	}
	g.key = key

	g.setShare(RoleTerminalTypist, 100*time.Second)
	guest := g.claims()
	guest.Action = ActTerminalAttach
	if gr, live := g.connectAs(t, guest).Grant(); !live || gr.AgentView {
		t.Fatalf("a guest who may type: %+v %v", gr, live)
	}
	guest.AgentView = true
	if _, err := g.verify(t, guest); reasonOf(err) != string(ReasonClaims) {
		t.Errorf("a guest's permit with the claim: %v", reasonOf(err))
	}
	if _, err := SignConnectionPermit(guest, g.now, g.kid, g.key); err == nil {
		t.Error("the claim minted for a guest")
	}
}
