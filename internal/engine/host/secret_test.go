// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/lem-app/lem/internal/engine/devstate"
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

// A removal taken replaces the secret at once, with no restart: the removed browser kept the old
// one, so an operation sealed under it no longer runs, a reply is sealed under a secret it never
// had, and a request that itself brings the removal gets the new secret, never the old.
func TestRemovalReplacesTheSecret(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	gone := devicetest.NewKey()
	h.dev.Add(gone)
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	h.expectRosterAck(h.dev.Head.Seq)
	old, oldKM := h.binding(), h.secret()

	// Sealed under the old secret, the removal in its own entries: the machine takes the removal
	// and then refuses it, so nothing is answered under the secret the removed browser holds.
	h.dev.Remove(gone)
	stale, err := oldKM.SealRequest(old, []byte(h.ended(createDoc)))
	if err != nil {
		t.Fatal(err)
	}
	om := h.opProof(h.dev, stale, h.ctr.Add(1))
	om.RC = rosterTexts(t, h.dev.Chain[1:])
	om.Permit = h.cp.opPermit(t, stale, "key-1", nil)
	h.sendOp(om)
	if r := h.result(om.ID); !h.refusedClear(r) || r.Reason != "device" {
		t.Fatalf("sealed under the secret its own entries replaced: %+v", r)
	}
	if now := h.binding(); now.Epoch != old.Epoch+1 || h.secret() == oldKM {
		t.Fatalf("after the removal: epoch %d, was %d", now.Epoch, old.Epoch)
	}

	// The next operation under the old secret, the machine already holding the removal.
	stale2, _ := oldKM.SealRequest(old, []byte(h.ended(createDoc)))
	msg, _ := protocol.OpProof{OpBinding: old, RequestHash: protocol.RequestHash(stale2), Device: h.dev.ID,
		RosterSeq: h.dev.Head.Seq, RosterHead: h.dev.Head.Hash, Counter: h.ctr.Add(1)}.Encode()
	psig, _ := protocol.SignP256(nil, h.dev.Key, msg)
	om2 := h.opProof(h.dev, stale2, h.ctr.Load())
	om2.DP = protocol.EncodeBase64URL(psig)
	om2.Permit = h.cp.opPermit(t, stale2, "key-1", nil)
	h.sendOp(om2)
	if r := h.result(om2.ID); !h.refusedClear(r) {
		t.Fatalf("sealed under the secret from before the removal: %+v", r)
	}

	// A remaining browser's next operation runs, and its reply does not open under the old secret.
	req := h.seal(createDoc)
	m := h.opProof(h.dev, req, h.ctr.Add(1))
	m.Permit = h.cp.opPermit(t, req, "key-1", nil)
	h.sendOp(m)
	r, reply := h.replyTo(m)
	if reply.State != "succeeded" {
		t.Fatalf("an operation under the new secret: %+v", reply)
	}
	sealed, _ := protocol.DecodeBase64URL(r.Sealed)
	if _, err := oldKM.OpenReply(old, req, sealed); err == nil {
		t.Fatal("the old secret opens a reply sealed after the removal")
	}
	if _, err := oldKM.OpenReply(h.binding(), req, sealed); err == nil {
		t.Fatal("the old secret opens a reply sealed after the removal, under the new epoch")
	}
}

// A browser that asks for the secret with the removal in its own entries gets the secret made for
// it, never the one the removed browser holds.
func TestSecretAskedWithTheRemovalIsTheNewOne(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	gone := devicetest.NewKey()
	h.dev.Add(gone)
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	h.expectRosterAck(h.dev.Head.Seq)
	oldKM := h.secret()

	h.dev.Remove(gone)
	m, priv := h.secretRequest(h.dev, h.ctr.Add(1))
	m.RC = rosterTexts(t, h.dev.Chain[1:])
	h.session().send(m)
	r := h.secretResult(m.ID)
	sealed, _ := protocol.DecodeBase64URL(r.Sealed)
	sb := protocol.SecretBinding{CPOrigin: h.cp.origin, MachineID: testMachine, KeyVersion: 1}
	km, err := protocol.OpenSecret(priv, sb, r.Epoch, sealed)
	if err != nil || r.Epoch != 2 || km == oldKM || km != h.secret() {
		t.Fatalf("asked with the removal: epoch %d %v", r.Epoch, err)
	}
}

// A hook that holds the first counter taken until released, once the request reached it: a
// removal delivered then is taken between the membership check and the counter.
func holdFirstCounter() (hooks, <-chan struct{}, chan<- struct{}) {
	reached, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	return hooks{beforeCounter: func() {
		once.Do(func() {
			close(reached)
			<-release
		})
	}}, reached, release
}

// The host times a removed browser's secret request just ahead of the removal: judged a member
// at the old head, it must not be answered with the secret made to keep it out, nor any.
func TestSecretRequestRacingItsRemovalGetsNothing(t *testing.T) {
	parallel(t)
	hk, reached, release := holdFirstCounter()
	h := newHarness(t, harnessOpts{hooks: hk})
	gone := devicetest.NewKey()
	h.dev.Add(gone)
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	h.expectRosterAck(h.dev.Head.Seq)

	m, _ := h.secretRequest(gone, 1)
	h.session().send(m)
	<-reached
	h.dev.Remove(gone)
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	h.expectRosterAck(h.dev.Head.Seq)
	close(release)
	if r := h.secretResult(m.ID); r.Sealed != "" || r.Reason != "device" {
		t.Fatalf("a secret request judged before its removal: %+v", r)
	}
	if h.binding().Epoch != 2 {
		t.Fatalf("epoch %d", h.binding().Epoch)
	}
}

// The same race for an operation of a browser that stays: judged under the old secret, it does
// not run, and nothing is sealed under a secret the removed browser holds.
func TestOperationRacingARemovalDoesNotRun(t *testing.T) {
	parallel(t)
	hk, reached, release := holdFirstCounter()
	h := newHarness(t, harnessOpts{hooks: hk})
	gone := devicetest.NewKey()
	h.dev.Add(gone)
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	h.expectRosterAck(h.dev.Head.Seq)

	id := h.operation(createDoc)
	<-reached
	h.dev.Remove(gone)
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	h.expectRosterAck(h.dev.Head.Seq)
	close(release)
	if r := h.result(id); !h.refusedClear(r) || r.Reason != "device" {
		t.Fatalf("an operation judged across a removal: %+v", r)
	}
	if _, reply := h.operateDoc(createDoc); reply.State != "succeeded" {
		t.Fatalf("the next operation, under the new secret: %+v", reply)
	}
}

// The new secret is on disk before the roster that removes: a roster write that fails leaves the
// new secret with the old roster, never the other way round.
func TestRemovalWritesTheSecretFirst(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	gone := devicetest.NewKey()
	h.dev.Add(gone)
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	h.expectRosterAck(h.dev.Head.Seq)
	before := h.binding().Epoch

	// The roster's file cannot be written; the secret's can.
	blocker := filepath.Join(h.dir.Path(), devstate.TrustFile+".tmp")
	if err := os.Mkdir(blocker, 0o700); err != nil {
		t.Fatal(err)
	}
	h.dev.Remove(gone)
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	waitFor(t, func() bool { _, e, _ := h.dir.MachineSecret(); return e == before+1 }, "the new secret")
	tr, err := h.dir.LoadTrust()
	if err != nil {
		t.Fatal(err)
	}
	if hd, _ := tr.Head(); hd.Seq == h.dev.Head.Seq {
		t.Fatal("the roster was written")
	}
	if err := os.Remove(blocker); err != nil {
		t.Fatal(err)
	}
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	h.expectRosterAck(h.dev.Head.Seq)
	if e := h.binding().Epoch; e != before+1 {
		t.Fatalf("epoch %d after the roster was written, want %d: one new secret for one removal", e, before+1)
	}
}

// A secret on disk made before the roster's removals (written by an engine that stopped between
// the two writes in the old order) is replaced at start, before anything is served.
func TestStartReplacesASecretOlderThanTheRoster(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	gone := devicetest.NewKey()
	h.dev.Add(gone)
	h.dev.Remove(gone)
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	h.expectRosterAck(h.dev.Head.Seq)
	km, epoch := h.secret(), h.binding().Epoch
	stale, _ := json.Marshal(map[string]any{"epoch": epoch, "km": protocol.EncodeBase64URL(km[:])})
	if err := h.dir.WriteFile(devstate.SecretFile, stale); err != nil {
		t.Fatal(err)
	}
	h.restart()
	if e := h.binding().Epoch; e != epoch+1 || h.secret() == km {
		t.Fatalf("after start: epoch %d, was %d", e, epoch)
	}
	if _, reply := h.operateDoc(createDoc); reply.State != "succeeded" {
		t.Fatalf("an operation under the secret made at start: %+v", reply)
	}
}
