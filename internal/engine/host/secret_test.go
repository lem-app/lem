// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"testing"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A request for the machine's secret, sealed to a key made for it, under the permit mut leaves.
func (h *harness) secretRequest(mut func(*protocol.OperationClaims)) (*wire.SecretRequestMsg, *ecdh.PrivateKey) {
	h.t.Helper()
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		h.t.Fatal(err)
	}
	epk := priv.PublicKey().Bytes()
	rqh := protocol.SecretRequestHash(epk)
	permit := h.cp.opPermit(h.t, nil, "s", func(oc *protocol.OperationClaims) {
		oc.RequestHash = protocol.EncodeBase64URL(rqh[:])
		if mut != nil {
			mut(oc)
		}
	})
	return &wire.SecretRequestMsg{Envelope: env(), EPK: protocol.EncodeBase64URL(epk), Permit: permit}, priv
}

func (h *harness) secretResult(id string) *wire.SecretResult {
	h.t.Helper()
	return h.expect(func(v any) bool {
		m, ok := v.(*wire.SecretResult)
		return ok && m.RequestID == id
	}, "secret.result").(*wire.SecretResult)
}

// The owner's browser gets the machine's secret from the machine, sealed to the key its permit
// names and signed for that key; another key under that permit, a guest, or the same permit
// again gets a reason for the audit and nothing else.
func TestSecretGoesToThePermitsKey(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	m, priv := h.secretRequest(nil)
	h.session().send(m)
	r := h.secretResult(m.ID)
	sealed, _ := protocol.DecodeBase64URL(r.Sealed)
	sig, _ := protocol.DecodeBase64URL(r.Sig)
	sb := protocol.SecretBinding{CPOrigin: h.cp.origin, MachineID: testMachine, KeyVersion: 1}
	pub := h.key.Public()
	if r.Reason != "" || r.Epoch != 1 || !(protocol.SecretReply{SecretBinding: sb, Epoch: 1, Key: [protocol.SecretKeyLen]byte(priv.PublicKey().Bytes()),
		Sealed: sealed}).Verify(pub[:], sig) {
		t.Fatalf("the answer: %+v", r)
	}
	km, err := protocol.OpenSecret(priv, sb, 1, sealed)
	if err != nil || km != h.secret() {
		t.Fatalf("opened %v", err)
	}

	again := *m
	h.session().send(&again)
	if r := h.secretResult(again.ID); r.Sealed != "" || r.Sig != "" || r.Reason != "replay" {
		t.Fatalf("the same permit again: %+v", r)
	}
	// The host's own key under the browser's permit.
	hm, _ := h.secretRequest(nil)
	host, _ := ecdh.P256().GenerateKey(rand.Reader)
	hm.EPK = protocol.EncodeBase64URL(host.PublicKey().Bytes())
	h.session().send(hm)
	if r := h.secretResult(hm.ID); r.Sealed != "" || r.Sig != "" || r.Reason != "operation" {
		t.Fatalf("the host's key: %+v", r)
	}
	gm, _ := h.secretRequest(func(c *protocol.OperationClaims) { c.Subject = guestSub })
	h.session().send(gm)
	if r := h.secretResult(gm.ID); r.Sealed != "" || r.Reason == "" {
		t.Fatalf("a guest: %+v", r)
	}
	// The secret is the machine's own and lasts: after a restart it is the same.
	h.restart()
	m2, priv2 := h.secretRequest(nil)
	h.session().send(m2)
	r2 := h.secretResult(m2.ID)
	sealed2, _ := protocol.DecodeBase64URL(r2.Sealed)
	if km2, err := protocol.OpenSecret(priv2, sb, r2.Epoch, sealed2); err != nil || r2.Epoch != 1 || km2 != km {
		t.Fatalf("after a restart: epoch %d %v", r2.Epoch, err)
	}
}

// The list of browsers an earlier release kept goes at the first start; nothing reads it.
func TestTheOldBrowserListGoes(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	for _, name := range []string{"trust.json", "trust.json.lock"} {
		if err := h.dir.WriteFile(name, []byte("{}")); err != nil {
			t.Fatal(err)
		}
	}
	h.restart()
	for _, name := range []string{"trust.json", "trust.json.lock"} {
		if _, err := h.dir.ReadFile(name, 64); !errors.Is(err, devstate.ErrNotExist) {
			t.Errorf("%s: %v", name, err)
		}
	}
}
