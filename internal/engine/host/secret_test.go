// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"crypto/ecdh"
	"crypto/rand"
	"testing"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// d's request for the machine's secret, sealed to a key it made for it.
func (h *harness) secretRequest(d *devicetest.Device, c uint64) (*wire.SecretRequestMsg, *ecdh.PrivateKey) {
	h.t.Helper()
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		h.t.Fatal(err)
	}
	epk := priv.PublicKey().Bytes()
	sb := protocol.SecretBinding{CPOrigin: h.cp.origin, MachineID: testMachine, KeyVersion: 1}
	msg, err := protocol.SecretProof{SecretBinding: sb, Key: [protocol.SecretKeyLen]byte(epk), Device: d.ID,
		RosterSeq: d.Head.Seq, RosterHead: d.Head.Hash, Counter: c}.Encode()
	if err != nil {
		h.t.Fatal(err)
	}
	sig, err := protocol.SignP256(nil, d.Key, msg)
	if err != nil {
		h.t.Fatal(err)
	}
	rqh := protocol.SecretRequestHash(epk)
	permit := h.cp.opPermit(h.t, nil, "s", func(oc *protocol.OperationClaims) { oc.RequestHash = protocol.EncodeBase64URL(rqh[:]) })
	return &wire.SecretRequestMsg{Envelope: env(), EPK: protocol.EncodeBase64URL(epk), Permit: permit, DK: protocol.EncodeBase64URL(d.ID[:]),
		DP: protocol.EncodeBase64URL(sig), RS: d.Head.Seq, RH: protocol.EncodeBase64URL(d.Head.Hash[:]), Ctr: c}, priv
}

func (h *harness) secretResult(id string) *wire.SecretResult {
	h.t.Helper()
	return h.expect(func(v any) bool {
		m, ok := v.(*wire.SecretResult)
		return ok && m.RequestID == id
	}, "secret.result").(*wire.SecretResult)
}

// A browser on the roster gets the machine's secret from the machine, sealed to the key it asked
// with and signed for that key and its proof; anyone else, or the same proof again, gets a reason
// for the audit and nothing else. Operations sealed under a replaced secret no longer run.
func TestSecretGoesOnlyToTheRoster(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	m, priv := h.secretRequest(h.dev, h.ctr.Add(1))
	h.session().send(m)
	r := h.secretResult(m.ID)
	sealed, _ := protocol.DecodeBase64URL(r.Sealed)
	sig, _ := protocol.DecodeBase64URL(r.Sig)
	sb := protocol.SecretBinding{CPOrigin: h.cp.origin, MachineID: testMachine, KeyVersion: 1}
	pub := h.key.Public()
	if r.Reason != "" || r.Epoch != 1 || !(protocol.SecretReply{SecretBinding: sb, Epoch: 1, Key: [protocol.SecretKeyLen]byte(priv.PublicKey().Bytes()),
		Device: h.dev.ID, Counter: m.Ctr, Sealed: sealed}).Verify(pub[:], sig) {
		t.Fatalf("the answer: %+v", r)
	}
	km, err := protocol.OpenSecret(priv, sb, 1, sealed)
	if err != nil || km != h.secret() {
		t.Fatalf("opened %v", err)
	}

	again := *m
	h.session().send(&again)
	if r := h.secretResult(again.ID); r.Sealed != "" || r.Reason != "replay" {
		t.Fatalf("the same proof again: %+v", r)
	}
	stranger := devicetest.NewKey()
	stranger.Head = h.dev.Head
	sm, _ := h.secretRequest(stranger, h.ctr.Add(1))
	h.session().send(sm)
	if r := h.secretResult(sm.ID); r.Sealed != "" || r.Reason != "device" {
		t.Fatalf("a browser not on the roster: %+v", r)
	}
	// The host's own key under the browser's proof.
	hm, _ := h.secretRequest(h.dev, h.ctr.Add(1))
	host, _ := ecdh.P256().GenerateKey(rand.Reader)
	hm.EPK = protocol.EncodeBase64URL(host.PublicKey().Bytes())
	h.session().send(hm)
	if r := h.secretResult(hm.ID); r.Sealed != "" || r.Reason == "" {
		t.Fatalf("the host's key: %+v", r)
	}

	// Replaced, as lem approve --replace replaces it: an engine that starts with it seals under
	// the next epoch, and an operation sealed under the old one is refused before its counter.
	old := h.binding()
	oldKM := h.secret()
	if _, err := h.dir.ReplaceMachineSecret(); err != nil {
		t.Fatal(err)
	}
	h.restart()
	stale, err := oldKM.SealRequest(old, []byte(h.ended(createDoc)))
	if err != nil {
		t.Fatal(err)
	}
	msg, _ := protocol.OpProof{OpBinding: old, RequestHash: protocol.RequestHash(stale), Device: h.dev.ID,
		RosterSeq: h.dev.Head.Seq, RosterHead: h.dev.Head.Hash, Counter: h.ctr.Add(1)}.Encode()
	psig, _ := protocol.SignP256(nil, h.dev.Key, msg)
	om := h.opProof(h.dev, stale, h.ctr.Load())
	om.DP = protocol.EncodeBase64URL(psig)
	om.Permit = h.cp.opPermit(t, stale, "key-1", nil)
	h.sendOp(om)
	if r := h.result(om.ID); !h.refusedClear(r) || r.Reason != "device" {
		t.Fatalf("sealed under the replaced secret: %+v", r)
	}
	m2, priv2 := h.secretRequest(h.dev, h.ctr.Add(1))
	h.session().send(m2)
	r2 := h.secretResult(m2.ID)
	sealed2, _ := protocol.DecodeBase64URL(r2.Sealed)
	if km2, err := protocol.OpenSecret(priv2, sb, r2.Epoch, sealed2); err != nil || r2.Epoch != 2 || km2 == oldKM || km2 != h.secret() {
		t.Fatalf("after the replacement: epoch %d %v", r2.Epoch, err)
	}
	if _, reply := h.operateDoc(createDoc); reply.State != "succeeded" {
		t.Fatalf("an operation under the new secret: %+v", reply)
	}
}
