// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

// A request the relay held back does not run after the end the browser sealed into it, on the
// machine's own clock; one sealed with an end the machine's clock cannot place does not run
// either. Both are refused once the counter is taken, so the browser hears a signed answer.
func TestOperationNotAfter(t *testing.T) {
	o := newOpFixture(t)
	at := func(end time.Time) string {
		return fmt.Sprintf(`{"key":"K","not_after":%d,"kind":"terminal.stop","target":{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{}}`, end.UnixMilli())
	}
	now := o.h.wall
	for _, c := range []struct {
		name string
		end  time.Time
		ok   bool
	}{
		{"delivered within its end", now.Add(time.Minute), true},
		{"delivered at its end, inside the clock allowance", now.Add(-ClockTolerance), true},
		{"held past its end and the allowance", now.Add(-ClockTolerance - time.Millisecond), false},
		{"held for an hour", now.Add(-time.Hour), false},
		{"an end as far ahead as a browser seals", now.Add(OpMaxLife + ClockTolerance), true},
		{"an end further ahead than any browser seals", now.Add(OpMaxLife + ClockTolerance + time.Millisecond), false},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, err := o.send(t, at(c.end))
			if c.ok {
				if err != nil {
					t.Fatalf("refused: %v", err)
				}
				return
			}
			var re *RejectError
			if !errors.As(err, &re) || re.Reason != ReasonTime || !re.Opened {
				t.Fatalf("got %v, want an opened time refusal", err)
			}
		})
	}
	if _, err := o.send(t, `{"key":"K","kind":"terminal.stop","not_after":0,"target":{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{}}`); reasonOf(err) != string(ReasonOperation) {
		t.Fatalf("no end: %v", err)
	}
	bare, err := testSecret.SealRequest(o.b, []byte(`{"key":"K","kind":"terminal.stop","target":{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", bare), bare, o.proof(o.h.dev, o.b, bare, o.next())); reasonOf(err) != string(ReasonOperation) {
		t.Fatalf("an end left out: %v", err)
	}
	if _, err := o.send(t, `{"key":"K","kind":"terminal.stop","not_after":"soon","target":{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{}}`); reasonOf(err) != string(ReasonOperation) {
		t.Fatalf("an end that is not a time: %v", err)
	}
}

// Which refusals come before the counter is taken, and so are answered by nobody, and which
// after, and so are answered sealed and signed.
func TestOperationRefusalOpened(t *testing.T) {
	o := newOpFixture(t)
	opened := func(err error) bool {
		var re *RejectError
		return errors.As(err, &re) && re.Opened
	}
	doc := o.createDoc("K", "/")
	req := o.seal(t, doc)
	ev := o.proof(o.h.dev, o.b, req, o.next())
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, OpEvidence{}); err == nil || opened(err) {
		t.Fatalf("no proof: %v", err)
	}
	stranger := newTestDevice()
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(stranger, o.b, req, o.next())); err == nil || opened(err) {
		t.Fatalf("a stranger: %v", err)
	}
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev); err != nil {
		t.Fatal(err)
	}
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev); reasonOf(err) != string(ReasonReplay) || opened(err) {
		t.Fatalf("a replayed counter: %v", err)
	}
	// Sealed under another secret: the proof holds, the bytes do not open.
	var km MachineSecret
	_, _ = rand.Read(km[:])
	other, _ := km.SealRequest(o.b, []byte(doc))
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", other), other, o.proof(o.h.dev, o.b, other, o.next())); !opened(err) {
		t.Fatalf("does not open: %v", err)
	}
	req2 := o.seal(t, doc)
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "other", req2), req2, o.proof(o.h.dev, o.b, req2, o.next())); !opened(err) {
		t.Fatalf("key not the permit's: %v", err)
	}
	// And no proof made under a replaced secret verifies.
	old := o.b
	o.h.v.SetSecret(km, o.b.Epoch+1)
	t.Cleanup(func() { o.h.v.SetSecret(testSecret, old.Epoch) })
	req3, _ := testSecret.SealRequest(old, []byte(fmt.Sprintf(`{"key":"K","not_after":%d,"kind":"terminal.stop","target":{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{}}`, o.notAfter())))
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req3), req3, o.proof(o.h.dev, old, req3, o.next())); reasonOf(err) != string(ReasonDevice) || opened(err) {
		t.Fatalf("a proof under the replaced secret: %v", err)
	}
}

type tookReplies map[replyKeyT]bool

type replyKeyT struct {
	d  DeviceID
	c  uint64
	rh [32]byte
}

func (r tookReplies) Took(d DeviceID, c uint64, rh [32]byte) bool { return r[replyKeyT{d, c, rh}] }

// A request sent again, the same bytes under the same proof, is told apart from a replay only
// once its proof verifies, and only for the request that proof signed.
func TestOperationRepeat(t *testing.T) {
	o := newOpFixture(t)
	took := tookReplies{}
	o.h.v.cfg.Replies = took
	req := o.seal(t, o.createDoc("K", "/"))
	c := o.next()
	ev := o.proof(o.h.dev, o.b, req, c)
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev); err != nil {
		t.Fatal(err)
	}
	took[replyKeyT{o.h.dev.id, c, RequestHash(req)}] = true
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev); !errors.Is(err, ErrRepeat) {
		t.Fatalf("sent again: %v", err)
	}
	// The host's own bytes under the counter the browser used: a proof that does not verify.
	forged := o.seal(t, o.createDoc("K", "/tmp/host"))
	fe := ev
	fe.Signature = append([]byte(nil), ev.Signature...)
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", forged), forged, fe); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("other bytes under the remembered proof: %v", err)
	}
	// The browser's counter on other bytes it never signed for at that counter.
	other := o.seal(t, o.createDoc("K", "/"))
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", other), other, o.proof(o.h.dev, o.b, other, c)); reasonOf(err) != string(ReasonReplay) || errors.Is(err, ErrRepeat) {
		t.Fatalf("a second request at one counter: %v", err)
	}
}

// What a browser on the roster sends to get the machine's secret, and what a host can do with it.
func TestSecretRequest(t *testing.T) {
	o := newOpFixture(t)
	sb := o.h.v.SecretBinding()
	ask := func(d *testDevice, b SecretBinding, epk []byte, c uint64) OpEvidence {
		msg, err := SecretProof{SecretBinding: b, Key: [SecretKeyLen]byte(epk), Device: d.id, RosterSeq: d.head.Seq,
			RosterHead: d.head.Hash, Counter: c}.Encode()
		if err != nil {
			t.Fatal(err)
		}
		sig, err := SignP256(rand.Reader, d.key, msg)
		if err != nil {
			t.Fatal(err)
		}
		return OpEvidence{DeviceEvidence: DeviceEvidence{Device: d.id, Signature: sig, RosterSeq: d.head.Seq, RosterHead: d.head.Hash}, Counter: c}
	}
	permit := func(epk []byte) []byte {
		h := SecretRequestHash(epk)
		return o.permitHash(t, o.owner(), "S", h, o.machine(), ActMachineOperate)
	}
	priv, _ := ecdh.P256().GenerateKey(rand.Reader)
	epk := priv.PublicKey().Bytes()
	c := o.next()
	ev := ask(o.h.dev, sb, epk, c)
	if err := o.h.v.VerifySecretRequest(permit(epk), epk, ev); err != nil {
		t.Fatalf("the owner's browser: %v", err)
	}
	if err := o.h.v.VerifySecretRequest(permit(epk), epk, ev); reasonOf(err) != string(ReasonReplay) {
		t.Fatalf("asked again at one counter: %v", err)
	}
	host, _ := ecdh.P256().GenerateKey(rand.Reader)
	hostEPK := host.PublicKey().Bytes()
	other := sb
	other.MachineID = "m_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ"
	for _, x := range []struct {
		name string
		want Reason
		err  func() error
	}{
		{"no proof", ReasonDevice, func() error { return o.h.v.VerifySecretRequest(permit(epk), epk, OpEvidence{}) }},
		{"the host's key under the browser's proof, its permit for the browser's", ReasonOperation, func() error {
			return o.h.v.VerifySecretRequest(permit(epk), hostEPK, ask(o.h.dev, sb, epk, o.next()))
		}},
		{"the host's key with a permit for it, under the browser's proof", ReasonDevice, func() error {
			return o.h.v.VerifySecretRequest(permit(hostEPK), hostEPK, ask(o.h.dev, sb, epk, o.next()))
		}},
		{"a browser not on the roster", ReasonDevice, func() error {
			return o.h.v.VerifySecretRequest(permit(hostEPK), hostEPK, ask(newTestDevice(), sb, hostEPK, o.next()))
		}},
		{"a proof for another machine", ReasonDevice, func() error {
			return o.h.v.VerifySecretRequest(permit(epk), epk, ask(o.h.dev, other, epk, o.next()))
		}},
		{"a tab's delegation", ReasonDevice, func() error {
			e := ask(o.h.dev, sb, epk, o.next())
			e.Delegation = &Delegation{}
			return o.h.v.VerifySecretRequest(permit(epk), epk, e)
		}},
		{"a permit for another act", ReasonScope, func() error {
			h := SecretRequestHash(epk)
			p := o.permitHash(t, o.owner(), "S", h, "trm_01ARZ3NDEKTSV4RRFFQ69G5FAV", ActShareGrant)
			return o.h.v.VerifySecretRequest(p, epk, ask(o.h.dev, sb, epk, o.next()))
		}},
		{"not a key", ReasonSize, func() error { return o.h.v.VerifySecretRequest(permit(epk), epk[:64], ev) }},
	} {
		if err := x.err(); reasonOf(err) != string(x.want) {
			t.Errorf("%s: %v, want %s", x.name, err, x.want)
		}
	}

	// The answer opens with the browser's key only, under the epoch the machine signed.
	sealed, err := testSecret.SealTo(nil, sb, 1, epk)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := OpenSecret(priv, sb, 1, sealed); err != nil || got != testSecret {
		t.Fatalf("opened as %x: %v", got[:4], err)
	}
	if _, err := OpenSecret(host, sb, 1, sealed); err == nil {
		t.Fatal("opened with the host's key")
	}
	if _, err := OpenSecret(priv, sb, 2, sealed); err == nil {
		t.Fatal("opened under another epoch")
	}
	if _, err := OpenSecret(priv, other, 1, sealed); err == nil {
		t.Fatal("opened for another machine")
	}
	pub, mk, _ := ed25519.GenerateKey(rand.Reader)
	r := SecretReply{SecretBinding: sb, Epoch: 1, Key: [SecretKeyLen]byte(epk), Device: o.h.dev.id, Counter: c, Sealed: sealed}
	msg, _ := r.Encode()
	sig := ed25519.Sign(mk, msg)
	if !r.Verify(pub, sig) {
		t.Fatal("the machine's answer refused")
	}
	for name, mod := range map[string]func(*SecretReply){
		"epoch":   func(r *SecretReply) { r.Epoch = 0 },
		"counter": func(r *SecretReply) { r.Counter++ },
		"key":     func(r *SecretReply) { r.Key = [SecretKeyLen]byte(hostEPK) },
		"sealed":  func(r *SecretReply) { r.Sealed = append([]byte{1}, sealed[1:]...) },
		"machine": func(r *SecretReply) { r.SecretBinding = other },
	} {
		x := r
		mod(&x)
		if x.Verify(pub, sig) {
			t.Errorf("an answer with another %s verified", name)
		}
	}
}

// What runs is narrowed to what the browser sealed: one kind on one target of that kind's, named
// by an exact ID. And with no roster pinned nothing is weighed at all, not even the counter.
func TestOperationTargetsAndScope(t *testing.T) {
	o := newOpFixture(t)
	const trm, app = "trm_01ARZ3NDEKTSV4RRFFQ69G5FAV", "app_01ARZ3NDEKTSV4RRFFQ69G5FAV"
	m := o.machine()
	for _, c := range []struct {
		kind   Action
		target Ref
		args   string
	}{
		{ActTerminalCreate, Ref{Kind: KindMachine, ID: m}, `{"label":"x","cols":80,"rows":24}`},
		{ActTerminalStop, Ref{Kind: KindTerminal, ID: trm}, `{}`},
		{ActTerminalRename, Ref{Kind: KindTerminal, ID: trm}, `{"label":"x"}`},
		{ActAppCreate, Ref{Kind: KindMachine, ID: m}, `{"label":"x","port":8080}`},
		{ActAppDelete, Ref{Kind: KindApp, ID: app}, `{}`},
		{ActAppRename, Ref{Kind: KindApp, ID: app}, `{"name":"x"}`},
		{ActAppDiscover, Ref{Kind: KindMachine, ID: m}, `{}`},
		{ActMachineUpdate, Ref{Kind: KindMachine, ID: m}, `{"version":"0.2.2"}`},
	} {
		doc := func(target Ref) string {
			return fmt.Sprintf(`{"key":"K","kind":"%s","target":{"kind":"%s","id":"%s"},"args":%s}`, c.kind, target.Kind, target.ID, c.args)
		}
		op, err := o.send(t, doc(c.target))
		if err != nil {
			t.Errorf("%s: %v", c.kind, err)
			continue
		}
		if g := op.Grant(); len(g.Scopes) != 1 || g.Scopes[0].Resource != c.target || len(g.Scopes[0].Actions) != 1 || g.Scopes[0].Actions[0] != c.kind {
			t.Errorf("%s: the grant reaches %+v", c.kind, g.Scopes)
		}
		wrong := []Ref{{Kind: KindMachine, ID: m}, {Kind: KindTerminal, ID: trm}, {Kind: KindApp, ID: app}}
		for _, w := range wrong {
			if w.Kind == c.target.Kind {
				continue
			}
			if _, err := o.send(t, doc(w)); reasonOf(err) != string(ReasonOperation) {
				t.Errorf("%s on a %s: %v", c.kind, w.Kind, err)
			}
		}
		var loose []string
		switch c.target.Kind {
		case KindTerminal:
			loose = []string{"trm_x", app, "TRM_01ARZ3NDEKTSV4RRFFQ69G5FAV", trm + "0", "trm_01ARZ3NDEKTSV4RRFFQ69G5FAU/"}
		case KindApp:
			loose = []string{"app_x", trm, "APP_01ARZ3NDEKTSV4RRFFQ69G5FAV", app + "0"}
		case KindMachine:
			loose = []string{"m_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ", strings.ToUpper(m)}
		}
		for _, id := range loose {
			if _, err := o.send(t, doc(Ref{Kind: c.target.Kind, ID: id})); reasonOf(err) != string(ReasonOperation) {
				t.Errorf("%s on %q: %v", c.kind, id, err)
			}
		}
	}

	chain := o.h.dev.chain
	o.h.dev.pin(nil)
	req := o.seal(t, o.createDoc("K", "/"))
	c := o.next()
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(o.h.dev, o.b, req, c)); !noRoster(err) {
		t.Fatalf("with no roster, a refusal that says what to do: %v", err)
	}
	o.h.dev.pin(chain)
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(o.h.dev, o.b, req, c)); err != nil {
		t.Fatalf("the counter was taken with no roster: %v", err)
	}
}

// The refusal a machine nobody approved gives says what to do about it.
func noRoster(err error) bool {
	var re *RejectError
	return errors.As(err, &re) && re.Reason == ReasonDevice && strings.Contains(re.Detail, "run lem approve")
}

// A browser whose count went back, from a profile restored from a backup, is told where the
// machine's count is, only once its proof verifies, and only for a counter below the window;
// nothing is taken and nothing runs, so the answer is no replay and no oracle of anything the
// browser's own key could not learn.
func TestOperationCounterBehind(t *testing.T) {
	o := newOpFixture(t)
	o.ctr = 200
	if _, err := o.send(t, o.createDoc("K", "/")); err != nil {
		t.Fatal(err)
	}
	max := o.ctr
	behindOf := func(err error) uint64 {
		var b *CounterBehind
		if errors.As(err, &b) {
			return b.Max
		}
		return 0
	}
	req := o.seal(t, o.createDoc("K", "/"))
	low := max - OpCounterWindow
	before := o.h.ctr.CounterNow(o.h.dev.id)
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(o.h.dev, o.b, req, low)); behindOf(err) != max {
		t.Fatalf("a counter below the window: %v", err)
	}
	if o.h.ctr.CounterNow(o.h.dev.id) != before {
		t.Fatal("a counter below the window moved the machine's count")
	}
	// Inside the window, a counter taken already stays a plain replay: no count is given.
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(o.h.dev, o.b, req, low+1)); behindOf(err) != 0 {
		t.Fatalf("inside the window: %v", err)
	}
	// Nobody else's proof, nor a forged one, is told anything.
	stranger := newTestDevice()
	stranger.head = o.h.dev.head
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(stranger, o.b, req, low)); behindOf(err) != 0 || reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("a stranger below the window: %v", err)
	}
	forged := o.proof(o.h.dev, o.b, req, low)
	forged.Counter = low - 1
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, forged); behindOf(err) != 0 {
		t.Fatalf("a proof for another counter: %v", err)
	}
	// Counting past it, the same browser operates again.
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(o.h.dev, o.b, req, max+1)); err != nil {
		t.Fatalf("past the machine's count: %v", err)
	}

	// The same for asking for the secret.
	priv, _ := ecdh.P256().GenerateKey(rand.Reader)
	epk := priv.PublicKey().Bytes()
	sb := o.h.v.SecretBinding()
	msg, _ := SecretProof{SecretBinding: sb, Key: [SecretKeyLen]byte(epk), Device: o.h.dev.id, RosterSeq: o.h.dev.head.Seq,
		RosterHead: o.h.dev.head.Hash, Counter: low}.Encode()
	sig, _ := SignP256(rand.Reader, o.h.dev.key, msg)
	ev := OpEvidence{DeviceEvidence: DeviceEvidence{Device: o.h.dev.id, Signature: sig, RosterSeq: o.h.dev.head.Seq, RosterHead: o.h.dev.head.Hash}, Counter: low}
	sp := o.permitHash(t, o.owner(), "S", SecretRequestHash(epk), o.machine(), ActMachineOperate)
	if err := o.h.v.VerifySecretRequest(sp, epk, ev); behindOf(err) != max+1 {
		t.Fatalf("asking for the secret below the window: %v", err)
	}
	// Signed for this asking only.
	m := SecretBehind{SecretBinding: sb, Key: [SecretKeyLen]byte(epk), Device: o.h.dev.id, Counter: low, Max: max + 1}
	ms, _ := m.Encode()
	s := ed25519.Sign(o.key, ms)
	if !m.Verify(o.key.Public().(ed25519.PublicKey), s) {
		t.Fatal("the machine's answer does not verify")
	}
	for name, mut := range map[string]func(*SecretBehind){
		"another count":   func(x *SecretBehind) { x.Max++ },
		"another counter": func(x *SecretBehind) { x.Counter++ },
		"another key":     func(x *SecretBehind) { x.Key[1] ^= 1 },
		"another browser": func(x *SecretBehind) { x.Device[0] ^= 1 },
		"another machine": func(x *SecretBehind) { x.MachineID += "x" },
	} {
		x := m
		mut(&x)
		if x.Verify(o.key.Public().(ed25519.PublicKey), s) {
			t.Errorf("%s: verified", name)
		}
	}
}

// A key asked with that is no point on the curve is refused before the proof is weighed.
func TestSecretRequestKeyIsAPoint(t *testing.T) {
	o := newOpFixture(t)
	epk := make([]byte, SecretKeyLen)
	epk[0] = 4
	epk[64] = 1
	sp := o.permitHash(t, o.owner(), "S", SecretRequestHash(epk), o.machine(), ActMachineOperate)
	err := o.h.v.VerifySecretRequest(sp, epk, OpEvidence{})
	var re *RejectError
	if !errors.As(err, &re) || re.Reason != ReasonOperation || !strings.Contains(re.Detail, "point") {
		t.Fatalf("an off-curve key: %v", err)
	}
}

// The secret's messages as the shared vectors have them, which the dashboard checks too.
func TestSecretVectors(t *testing.T) {
	var f struct {
		Secret struct {
			KM, CPOrigin, MachineID                    string
			KeyVersion, Epoch                          uint32
			EPKD, EPK, DK, RosterHead, ProofMessage    string
			RosterSeq                                  uint32
			Counter, BehindMax                         uint64
			Sealed, ReplyMessage, MachinePub, ReplySig string
			BehindMessage, BehindSig                   string
		}
	}
	var raw struct {
		Secret map[string]any `json:"secret"`
	}
	readVectorFile(t, "device-v1-vectors.json", &raw)
	str := func(k string) string { s, _ := raw.Secret[k].(string); return s }
	num := func(k string) uint64 { n, _ := raw.Secret[k].(float64); return uint64(n) }
	s := &f.Secret
	s.KM, s.CPOrigin, s.MachineID = str("km_hex"), str("cp_origin"), str("machine_id")
	s.KeyVersion, s.Epoch, s.RosterSeq = uint32(num("key_version")), uint32(num("epoch")), uint32(num("roster_seq"))
	s.EPKD, s.EPK, s.DK, s.RosterHead, s.ProofMessage = str("epk_d_hex"), str("epk_hex"), str("dk_hex"), str("roster_head_hex"), str("proof_message_hex")
	s.Counter, s.BehindMax = num("ctr"), num("behind_ctr_max")
	s.Sealed, s.ReplyMessage, s.MachinePub, s.ReplySig = str("sealed_b64"), str("reply_message_hex"), str("machine_pub_hex"), str("reply_sig_hex")
	s.BehindMessage, s.BehindSig = str("behind_message_hex"), str("behind_sig_hex")

	b := SecretBinding{CPOrigin: s.CPOrigin, MachineID: s.MachineID, KeyVersion: s.KeyVersion}
	epk := [SecretKeyLen]byte(unhex(t, s.EPK))
	dk := DeviceID(unhex(t, s.DK))
	pm, err := SecretProof{SecretBinding: b, Key: epk, Device: dk, RosterSeq: s.RosterSeq, RosterHead: [32]byte(unhex(t, s.RosterHead)), Counter: s.Counter}.Encode()
	if err != nil || hex.EncodeToString(pm) != s.ProofMessage {
		t.Fatalf("proof message: %x %v", pm, err)
	}
	sealed, err := base64.RawURLEncoding.DecodeString(s.Sealed)
	if err != nil {
		t.Fatal(err)
	}
	pub := unhex(t, s.MachinePub)
	reply := SecretReply{SecretBinding: b, Epoch: s.Epoch, Key: epk, Device: dk, Counter: s.Counter, Sealed: sealed}
	if rm, err := reply.Encode(); err != nil || hex.EncodeToString(rm) != s.ReplyMessage || !reply.Verify(pub, unhex(t, s.ReplySig)) {
		t.Fatalf("reply message: %x %v", rm, err)
	}
	priv, err := ecdh.P256().NewPrivateKey(unhex(t, s.EPKD))
	if err != nil {
		t.Fatal(err)
	}
	if km, err := OpenSecret(priv, b, s.Epoch, sealed); err != nil || hex.EncodeToString(km[:]) != s.KM {
		t.Fatalf("opened: %v", err)
	}
	behind := SecretBehind{SecretBinding: b, Key: epk, Device: dk, Counter: s.Counter, Max: s.BehindMax}
	if bm, err := behind.Encode(); err != nil || hex.EncodeToString(bm) != s.BehindMessage || s.BehindMax == 0 || !behind.Verify(pub, unhex(t, s.BehindSig)) {
		t.Fatalf("behind message: %x %v", bm, err)
	}
}
