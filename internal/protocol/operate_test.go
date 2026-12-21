// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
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

type opVectors struct {
	KM          string `json:"km_hex"`
	CPOrigin    string `json:"cp_origin"`
	MachineID   string `json:"machine_id"`
	KeyVersion  uint32 `json:"key_version"`
	Epoch       uint32 `json:"epoch"`
	Doc         string `json:"doc"`
	Nonce       string `json:"nonce_hex"`
	Request     string `json:"request_b64"`
	RequestHash string `json:"request_hash_hex"`
	DK          string `json:"dk_hex"`
	RosterSeq   uint32 `json:"roster_seq"`
	RosterHead  string `json:"roster_head_hex"`
	Counter     uint64 `json:"ctr"`
	Message     string `json:"proof_message_hex"`
	Sig         string `json:"proof_sig_hex"`
	Reply       string `json:"reply"`
	ReplyNonce  string `json:"reply_nonce_hex"`
	Sealed      string `json:"sealed_b64"`
	ReplyMsg    string `json:"reply_message_hex"`
	MachinePub  string `json:"machine_pub_hex"`
	ReplySig    string `json:"reply_sig_hex"`
	Refused     []struct {
		ID      string `json:"id"`
		Side    string `json:"side"`
		Flip    int    `json:"flip"`
		Request string `json:"request_b64"`
		Sealed  string `json:"sealed_b64"`
	} `json:"refused"`
	Counters []struct {
		Take uint64 `json:"take"`
		OK   bool   `json:"ok"`
	} `json:"counters"`
}

func b64d(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestOperationVectors(t *testing.T) {
	var f struct {
		Device struct {
			Pub string `json:"pub_hex"`
		} `json:"device"`
		Op opVectors `json:"operation"`
	}
	readVectorFile(t, "device-v1-vectors.json", &f)
	v := f.Op
	km := MachineSecret(unhex(t, v.KM))
	b := OpBinding{CPOrigin: v.CPOrigin, MachineID: v.MachineID, KeyVersion: v.KeyVersion, Epoch: v.Epoch}
	to := ReplyTo{Device: DeviceID(unhex(t, v.DK)), Counter: v.Counter}

	request, err := km.SealRequestWith(b, unhex(t, v.Nonce), []byte(v.Doc))
	if err != nil || !bytes.Equal(request, b64d(t, v.Request)) || len(request) != OpRequestLen {
		t.Fatalf("sealed request differs (%d bytes): %v", len(request), err)
	}
	if doc, err := km.OpenRequest(b, request); err != nil || string(doc) != v.Doc {
		t.Fatalf("request opened as %q: %v", doc, err)
	}
	rh := RequestHash(request)
	if hex.EncodeToString(rh[:]) != v.RequestHash {
		t.Fatal("request hash differs")
	}
	msg, err := OpProof{OpBinding: b, RequestHash: rh, Device: DeviceID(unhex(t, v.DK)), RosterSeq: v.RosterSeq,
		RosterHead: [32]byte(unhex(t, v.RosterHead)), Counter: v.Counter}.Encode()
	if err != nil || hex.EncodeToString(msg) != v.Message {
		t.Fatalf("proof message differs: %x %v", msg, err)
	}
	if !VerifyP256(unhex(t, f.Device.Pub), msg, unhex(t, v.Sig)) {
		t.Fatal("the vector's proof does not verify")
	}

	sealed, err := km.SealReplyWith(b, unhex(t, v.ReplyNonce), request, []byte(v.Reply))
	if err != nil || !bytes.Equal(sealed, b64d(t, v.Sealed)) || len(sealed) != OpReplyLen {
		t.Fatalf("sealed reply differs (%d bytes): %v", len(sealed), err)
	}
	if r, err := km.OpenReply(b, request, sealed); err != nil || string(r) != v.Reply {
		t.Fatalf("reply opened as %q: %v", r, err)
	}
	rmsg, err := SealedReplyMessage(b, request, to, sealed)
	if err != nil || hex.EncodeToString(rmsg) != v.ReplyMsg {
		t.Fatalf("reply message differs: %v", err)
	}
	mpub := unhex(t, v.MachinePub)
	if !VerifySealedReply(mpub, b, request, to, sealed, unhex(t, v.ReplySig)) {
		t.Fatal("the vector's reply signature does not verify")
	}

	for _, r := range v.Refused {
		req, sl, sig := append([]byte(nil), request...), append([]byte(nil), sealed...), unhex(t, v.ReplySig)
		if r.Request != "" {
			req = b64d(t, r.Request)
		}
		if r.Sealed != "" {
			sl = b64d(t, r.Sealed)
		}
		var ok bool
		at := to
		if r.ID == "sig-for-another-counter" {
			at.Counter++
		}
		switch r.Side {
		case "request":
			if r.Flip >= 0 {
				req[r.Flip] ^= 1
			}
			_, err := km.OpenRequest(b, req)
			ok = err == nil
		case "reply":
			if r.Flip >= 0 {
				sl[r.Flip] ^= 1
			}
			_, err := km.OpenReply(b, req, sl)
			ok = err == nil
		case "sig":
			if r.Flip >= 0 {
				sl[r.Flip] ^= 1
			}
			ok = VerifySealedReply(mpub, b, req, at, sl, sig)
		default:
			t.Fatalf("%s: side %q", r.ID, r.Side)
		}
		if ok {
			t.Errorf("%s: accepted", r.ID)
		}
	}

	var w OpCounter
	for i, s := range v.Counters {
		next, ok := w.Take(s.Take)
		if ok != s.OK {
			t.Fatalf("counter step %d (%d): %v, want %v", i, s.Take, ok, s.OK)
		}
		if ok {
			w = next
		}
	}
}

// A machine with the permit vectors' anchor and owner, the test browser on its roster, and the
// test secret: everything a browser and a control plane need to send it an operation.
type opFixture struct {
	f   *permitFile
	h   *testHost
	key ed25519.PrivateKey
	now time.Time
	b   OpBinding
	ctr uint64
}

func newOpFixture(t *testing.T) *opFixture {
	t.Helper()
	f := loadPermits(t)
	h := newTestHost(t, f)
	return &opFixture{f: f, h: h, key: ed25519.NewKeyFromSeed(unhex(t, f.Keys.Anchor.Seed)),
		now: time.Unix(f.Context.CPNow, 0), b: h.v.Binding()}
}

func (o *opFixture) machine() string { return o.f.Context.MachineID }

func (o *opFixture) ended(doc string) string {
	// Its own, not one in its arguments: share.grant's has one.
	if head, _, _ := strings.Cut(doc, `"args"`); strings.Contains(head, `"not_after"`) {
		return doc
	}
	return strings.Replace(doc, `,"kind":`, fmt.Sprintf(`,"not_after":%d,"kind":`, o.notAfter()), 1)
}

// A minute past the machine's clock, as a browser that waits a minute would send it.
func (o *opFixture) notAfter() int64 { return o.h.wall.Add(time.Minute).UnixMilli() }

// doc as a browser seals it: given no not_after, it gets notAfter.
func (o *opFixture) seal(t *testing.T, doc string) []byte {
	t.Helper()
	r, err := testSecret.SealRequest(o.b, []byte(o.ended(doc)))
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// The control plane's permit to relay request: it names the machine and the sealed bytes only.
func (o *opFixture) permit(t *testing.T, sub, opk string, request []byte) []byte {
	t.Helper()
	return o.permitFor(t, sub, opk, request, o.f.Context.MachineID, ActMachineOperate)
}

func (o *opFixture) permitFor(t *testing.T, sub, opk string, request []byte, res string, act Action) []byte {
	t.Helper()
	return o.permitHash(t, sub, opk, RequestHash(request), res, act)
}

func (o *opFixture) permitHash(t *testing.T, sub, opk string, rh [32]byte, res string, act Action) []byte {
	t.Helper()
	jti := make([]byte, 16)
	_, _ = rand.Read(jti)
	ctx := o.f.Context
	c := OperationClaims{
		PermitClaims: PermitClaims{Issuer: ctx.CPOrigin, Audience: AudiencePrefix + ctx.MachineID, Subject: sub,
			Tenant: ctx.Owner["ten"], PermitID: EncodeBase64URL(jti), PolicyEpoch: uint64(ctx.PolicyEpochMax),
			KeyVersion: 1, Resource: res, Action: act, Version: 1},
		OpKey: opk, RequestHash: EncodeBase64URL(rh[:]),
	}
	p, err := SignOperationPermit(c, o.now, o.f.Keys.Anchor.Kid, o.key)
	if err != nil {
		t.Fatal(err)
	}
	return []byte(p)
}

// d's proof for request at counter c, made as a browser makes it.
func (o *opFixture) proof(d *testDevice, b OpBinding, request []byte, c uint64) OpEvidence {
	msg, err := OpProof{OpBinding: b, RequestHash: RequestHash(request), Device: d.id, RosterSeq: d.head.Seq,
		RosterHead: d.head.Hash, Counter: c}.Encode()
	if err != nil {
		panic(err)
	}
	sig, err := SignP256(rand.Reader, d.key, msg)
	if err != nil {
		panic(err)
	}
	return OpEvidence{DeviceEvidence: DeviceEvidence{Device: d.id, Signature: sig, RosterSeq: d.head.Seq, RosterHead: d.head.Hash},
		Counter: c}
}

func (o *opFixture) next() uint64 { o.ctr++; return o.ctr }

func (o *opFixture) owner() string { return o.f.Context.Owner["sub"] }

func (o *opFixture) createDoc(key, cwd string) string {
	return `{"key":"` + key + `","kind":"terminal.create","target":{"kind":"machine","id":"` + o.machine() +
		`"},"args":{"label":"build","cols":80,"rows":24,"cwd":"` + cwd + `"}}`
}

// The browser's request, as the control plane relays it, with a fresh counter.
func (o *opFixture) send(t *testing.T, doc string) (VerifiedOperation, error) {
	t.Helper()
	req := o.seal(t, doc)
	return o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(o.h.dev, o.b, req, o.next()))
}

func TestOperationRuns(t *testing.T) {
	o := newOpFixture(t)
	doc := o.ended(o.createDoc("K", "/home/lem/src"))
	op, err := o.send(t, doc)
	if err != nil || !op.Valid() {
		t.Fatalf("the owner's browser's operation refused: %v", err)
	}
	if string(op.Request()) != doc || op.Document().Kind != ActTerminalCreate || op.Document().Key != "K" {
		t.Fatalf("verified operation %+v", op.Document())
	}
	g := op.Grant()
	if len(g.Scopes) != 1 || g.Scopes[0].Resource != (Ref{Kind: KindMachine, ID: o.machine()}) ||
		len(g.Scopes[0].Actions) != 1 || g.Scopes[0].Actions[0] != ActTerminalCreate {
		t.Fatalf("grant %+v", g.Scopes)
	}
	op.Request()[0] = 'x'
	op.Grant().Scopes[0].Actions[0] = ActAppDelete
	if op.Request()[0] != '{' || op.Grant().Scopes[0].Actions[0] != ActTerminalCreate {
		t.Fatal("VerifiedOperation is mutable through its accessors")
	}
	if (VerifiedOperation{}).Valid() {
		t.Fatal("zero VerifiedOperation is valid")
	}
}

// What a host holding a permit key, but no browser key and no machine secret, can and cannot do.
func TestOperationHostAttacks(t *testing.T) {
	o := newOpFixture(t)
	doc := o.createDoc("K", "/home/lem/src")
	reason := func(err error) Reason {
		if err == nil {
			return "accepted"
		}
		return Reason(reasonOf(err))
	}
	other := newTestKey()
	for _, c := range []struct {
		name string
		want Reason
		send func(t *testing.T) error
	}{
		{"no proof", ReasonDevice, func(t *testing.T) error {
			req := o.seal(t, doc)
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, OpEvidence{})
			return err
		}},
		{"a proof for another machine", ReasonDevice, func(t *testing.T) error {
			req := o.seal(t, doc)
			b := o.b
			b.MachineID = "m_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ"
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(o.h.dev, b, req, o.next()))
			return err
		}},
		{"a proof for another control plane", ReasonDevice, func(t *testing.T) error {
			req := o.seal(t, doc)
			b := o.b
			b.CPOrigin = "https://other.example"
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(o.h.dev, b, req, o.next()))
			return err
		}},
		{"a proof for another operation", ReasonOperation, func(t *testing.T) error {
			// The browser proved a stop; the host relays a create it sealed under a permit for it.
			stop := o.seal(t, `{"key":"K","kind":"terminal.stop","target":{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{}}`)
			ev := o.proof(o.h.dev, o.b, stop, o.next())
			req := o.seal(t, doc)
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev)
			if reasonOf(err) == string(ReasonDevice) {
				return reject(ReasonOperation, "refused at the proof")
			}
			return err
		}},
		{"altered arguments", ReasonDevice, func(t *testing.T) error {
			req := o.seal(t, doc)
			ev := o.proof(o.h.dev, o.b, req, o.next())
			req[500] ^= 1
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev)
			return err
		}},
		{"a request the host sealed itself, with a stolen proof's fields", ReasonDevice, func(t *testing.T) error {
			ev := o.proof(o.h.dev, o.b, o.seal(t, doc), o.next())
			var km MachineSecret
			_, _ = rand.Read(km[:])
			req, _ := km.SealRequest(o.b, []byte(o.createDoc("K", "/tmp/host")))
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev)
			return err
		}},
		{"a key not on the roster", ReasonDevice, func(t *testing.T) error {
			req := o.seal(t, doc)
			other.head = o.h.dev.head
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(other, o.b, req, o.next()))
			return err
		}},
		{"a head this machine's roster never had", ReasonDevice, func(t *testing.T) error {
			req := o.seal(t, doc)
			ev := o.proof(o.h.dev, o.b, req, o.next())
			ev.RosterHead[0] ^= 1
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev)
			return err
		}},
		{"a tab's delegation", ReasonDevice, func(t *testing.T) error {
			req := o.seal(t, doc)
			ev := o.proof(o.h.dev, o.b, req, o.next())
			ev.Delegation = &Delegation{}
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev)
			return err
		}},
		{"the control plane's own share.grant permit, with the browser's proof", ReasonScope, func(t *testing.T) error {
			req := o.seal(t, doc)
			p := o.permitFor(t, o.owner(), "K", req, "trm_01ARZ3NDEKTSV4RRFFQ69G5FAV", ActShareGrant)
			_, err := o.h.v.VerifyOperationRequest(p, req, o.proof(o.h.dev, o.b, req, o.next()))
			return err
		}},
		{"a guest's permit", ReasonPrincipal, func(t *testing.T) error {
			req := o.seal(t, doc)
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, "u_01JDX5Q0Z8K3M4N5P6R7S8T9GB", "K", req), req, o.proof(o.h.dev, o.b, req, o.next()))
			return err
		}},
		{"bytes of another size", ReasonSize, func(t *testing.T) error {
			req := append(o.seal(t, doc), 0)
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(o.h.dev, o.b, req, o.next()))
			return err
		}},
		{"a counter of zero", ReasonReplay, func(t *testing.T) error {
			req := o.seal(t, doc)
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(o.h.dev, o.b, req, 0))
			return err
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := reason(c.send(t)); got != c.want {
				t.Fatalf("got %s, want %s", got, c.want)
			}
		})
	}
	if _, err := o.send(t, doc); err != nil {
		t.Fatalf("the browser's own operation after the attacks: %v", err)
	}
}

// The counter is the replay control: a permit is the host's to mint again, a proof is not.
func TestOperationCounter(t *testing.T) {
	o := newOpFixture(t)
	req := o.seal(t, o.createDoc("K", "/home/lem/src"))
	ev := o.proof(o.h.dev, o.b, req, 5)
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev); err != nil {
		t.Fatal(err)
	}
	// The same proof under a fresh permit: the host can mint those.
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev); reasonOf(err) != string(ReasonReplay) {
		t.Fatalf("a replayed counter: %v", err)
	}
	// After a restart: a new verifier over the counters kept on disk.
	v2, err := NewPermitVerifier(o.h.v.cfg)
	if err != nil {
		t.Fatal(err)
	}
	v2.SetSession(*o.h.v.session)
	if _, err := v2.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, ev); reasonOf(err) != string(ReasonReplay) {
		t.Fatalf("a counter replayed after a restart: %v", err)
	}
	// Held back and sent late, past the window: refused, like a drop, and nothing runs; the browser
	// that sent it, if it still waits, is told the machine's count, signed for that request alone.
	late := o.seal(t, o.createDoc("K2", "/home/lem/src"))
	lateEv := o.proof(o.h.dev, o.b, late, 6)
	for c := uint64(7); c < 7+OpCounterWindow; c++ {
		r := o.seal(t, o.createDoc("K3", "/"))
		if _, err := v2.VerifyOperationRequest(o.permit(t, o.owner(), "K3", r), r, o.proof(o.h.dev, o.b, r, c)); err != nil {
			t.Fatal(err)
		}
	}
	var behind *CounterBehind
	if _, err := v2.VerifyOperationRequest(o.permit(t, o.owner(), "K2", late), late, lateEv); !errors.As(err, &behind) || behind.Max != 6+OpCounterWindow {
		t.Fatalf("a request held back past the window: %v", err)
	}
	// A proof that does not verify takes no counter: the host cannot burn a browser's next one.
	n := o.seal(t, o.createDoc("K4", "/"))
	good := o.proof(o.h.dev, o.b, n, 1000)
	bad := good
	bad.Signature = append([]byte(nil), good.Signature...)
	bad.Signature[10] ^= 1
	if _, err := v2.VerifyOperationRequest(o.permit(t, o.owner(), "K4", n), n, bad); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("a forged proof: %v", err)
	}
	if _, err := v2.VerifyOperationRequest(o.permit(t, o.owner(), "K4", n), n, good); err != nil {
		t.Fatalf("the browser's own counter after a forged one: %v", err)
	}
}

// A machine whose roster was made anew no longer takes a browser of the old one.
func TestOperationAfterRosterReplaced(t *testing.T) {
	o := newOpFixture(t)
	old := o.h.dev
	fresh := newTestDevice()
	o.h.dev.pin(fresh.chain)
	req := o.seal(t, o.createDoc("K", "/"))
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req, o.proof(old, o.b, req, o.next())); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("a browser of the replaced roster: %v", err)
	}
}

// A browser cannot know how far a machine's roster got, so it brings every entry after the first:
// the machine passes over those it went through and takes the rest, and an entry it holds another
// way is refused.
func TestOperationBringsTheRoster(t *testing.T) {
	o := newOpFixture(t)
	owner := o.h.dev
	b, c := newTestKey(), newTestKey()
	owner.add(b)
	owner.add(c)
	o.h.dev.pin(owner.chain[:2])
	send := func(rc []RosterEntry) error {
		req := o.seal(t, o.createDoc(fmt.Sprintf("K%d", o.ctr), "/"))
		ev := o.proof(c, o.b, req, o.next())
		ev.Roster = rc
		_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), fmt.Sprintf("K%d", o.ctr-1), req), req, ev)
		return err
	}
	other := newTestDevice()
	forged := owner.chain[1]
	forged.Devices = []RosterDevice{{Sig: [P256PublicKeyLen]byte(other.pub)}}
	if err := send([]RosterEntry{forged, owner.chain[2]}); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("an entry the machine holds another way: %v", err)
	}
	// Genuine entries, copied by a browser on none of them, move the machine nowhere.
	stranger := newTestKey()
	stranger.head = owner.head
	req := o.seal(t, o.createDoc("KS", "/"))
	ev := o.proof(stranger, o.b, req, o.next())
	ev.Roster = owner.chain[1:]
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "KS", req), req, ev); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("a stranger's proof under copied entries: %v", err)
	}
	if h, _ := o.h.dev.RosterHead(); h.Seq != 1 {
		t.Fatalf("a stranger's proof moved the machine to %d", h.Seq)
	}
	if err := send(owner.chain[1:]); err != nil {
		t.Fatalf("every entry after the first: %v", err)
	}
	if h, _ := o.h.dev.RosterHead(); h.Seq != 2 {
		t.Fatalf("machine at %d", h.Seq)
	}
}

// What the browser sealed, the host relays: only a document the browser wrote runs, exactly.
func TestOperationDocument(t *testing.T) {
	o := newOpFixture(t)
	m := o.machine()
	doc := `{"key":"K","kind":"terminal.create","target":{"kind":"machine","id":"` + m + `"},"args":{"label":"build","cols":80,"rows":24}}`
	r := strings.Replace
	for _, c := range []struct {
		name, doc string
		ok        bool
	}{
		{"as written", doc, true},
		{"a duplicate member", r(doc, `"kind":"terminal.create",`, `"kind":"terminal.create","kind":"app.create",`, 1), false},
		{"key not the permit's opk", r(doc, `"key":"K"`, `"key":"other"`, 1), false},
		{"not an object", `["` + doc + `"]`, false},
		{"invalid UTF-8", r(doc, `"build"`, "\"b\xffd\"", 1), false},
		{"a case-folded key", r(doc, `{"key":"K",`, `{"key":"K","Key":"other",`, 1), false},
		{"an unknown member", r(doc, `{"key":`, `{"note":"x","key":`, 1), false},
		{"a kind no browser sends", r(doc, `"kind":"terminal.create"`, `"kind":"machine.key"`, 1), false},
		{"another machine", r(doc, m, "m_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ", 1), false},
		{"a create on a terminal", r(doc, `{"kind":"machine","id":"`+m+`"}`, `{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"}`, 1), false},
		{"a stop on the machine", r(doc, `"terminal.create"`, `"terminal.stop"`, 1), false},
		{"a stop on a terminal", `{"key":"K","kind":"terminal.stop","target":{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{}}`, true},
		{"a rename on an app", `{"key":"K","kind":"app.rename","target":{"kind":"app","id":"app_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{"name":"x"}}`, true},
		{"a target with an extra member", r(doc, `"id":"`+m+`"}`, `"id":"`+m+`","x":1}`, 1), false},
		{"args not an object", r(doc, `{"label":"build","cols":80,"rows":24}`, `["build"]`, 1), false},
		{"no args", r(doc, `,"args":{"label":"build","cols":80,"rows":24}`, ``, 1), false},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, err := o.send(t, c.doc)
			if c.ok != (err == nil) {
				t.Fatalf("got %v, want ok %v", err, c.ok)
			}
			if !c.ok && reasonOf(err) != string(ReasonOperation) {
				t.Fatalf("reason %v", err)
			}
		})
	}
	if _, err := testSecret.SealRequest(o.b, []byte(r(doc, `"build"`, `"`+strings.Repeat("x", OpArgsPadded)+`"`, 1))); err == nil {
		t.Fatal("a document past the padded size sealed")
	}
}

// The host relays bytes of one size whatever the operation, with none of its arguments.
func TestOperationSealHidesArguments(t *testing.T) {
	o := newOpFixture(t)
	secrets := []string{"/home/someone/very-private-project", "payroll-2027", "54321"}
	docs := []string{
		o.createDoc("K", secrets[0]),
		`{"key":"K","kind":"app.create","target":{"kind":"machine","id":"` + o.machine() + `"},"args":{"name":"` + secrets[1] + `","port":` + secrets[2] + `}}`,
		`{"key":"K","kind":"terminal.stop","target":{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{}}`,
	}
	for i, d := range docs {
		req := o.seal(t, d)
		if len(req) != OpRequestLen {
			t.Fatalf("doc %d: %d bytes", i, len(req))
		}
		relayed := string(req) + EncodeBase64URL(req)
		for _, s := range append(secrets, "terminal", "app.create", o.machine()) {
			if strings.Contains(relayed, s) {
				t.Fatalf("doc %d: the relayed bytes carry %q", i, s)
			}
		}
	}
	// And the replies: a refusal and a long success are one size.
	req := o.seal(t, docs[0])
	short, err := testSecret.SealReply(o.b, req, []byte(`{"state":"failed","error":{"code":"not_found","message":"not found","retryable":false}}`))
	if err != nil {
		t.Fatal(err)
	}
	long, err := testSecret.SealReply(o.b, req, []byte(`{"key":"K","state":"succeeded","op_id":"x","target":{"kind":"terminal","id":"`+strings.Repeat("y", 20000)+`"}}`))
	if err != nil {
		t.Fatal(err)
	}
	if len(short) != OpReplyLen || len(long) != OpReplyLen {
		t.Fatalf("replies of %d and %d bytes", len(short), len(long))
	}
}

// The host can neither make a reply nor move one to another request, another sending of it, or
// another browser.
func TestSealedReplySignature(t *testing.T) {
	o := newOpFixture(t)
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	reqA, reqB := o.seal(t, o.createDoc("A", "/")), o.seal(t, o.createDoc("B", "/"))
	to := ReplyTo{Device: o.h.dev.id, Counter: 7}
	ok := []byte(`{"key":"A","state":"succeeded"}`)
	sealed, _ := testSecret.SealReply(o.b, reqA, ok)
	msg, _ := SealedReplyMessage(o.b, reqA, to, sealed)
	sig := ed25519.Sign(priv, msg)
	if !VerifySealedReply(pub, o.b, reqA, to, sealed, sig) {
		t.Fatal("the machine's reply refused")
	}
	if VerifySealedReply(pub, o.b, reqB, to, sealed, sig) {
		t.Fatal("a reply moved to another request verified")
	}
	if _, err := testSecret.OpenReply(o.b, reqB, sealed); err == nil {
		t.Fatal("a reply moved to another request opened")
	}
	if VerifySealedReply(pub, o.b, reqA, ReplyTo{Device: to.Device, Counter: 8}, sealed, sig) {
		t.Fatal("a reply verified for another counter")
	}
	if VerifySealedReply(pub, o.b, reqA, ReplyTo{Device: newTestDevice().id, Counter: 7}, sealed, sig) {
		t.Fatal("a reply verified for another browser")
	}
	for name, other := range map[string]OpBinding{
		"machine": {CPOrigin: o.b.CPOrigin, MachineID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ", KeyVersion: o.b.KeyVersion, Epoch: o.b.Epoch},
		"epoch":   {CPOrigin: o.b.CPOrigin, MachineID: o.b.MachineID, KeyVersion: o.b.KeyVersion, Epoch: o.b.Epoch + 1},
	} {
		if VerifySealedReply(pub, other, reqA, to, sealed, sig) {
			t.Fatalf("a reply verified under another %s", name)
		}
	}
	// A failure the host made and signed with its own key.
	_, hostKey, _ := ed25519.GenerateKey(rand.Reader)
	fail, _ := testSecret.SealReply(o.b, reqA, []byte(`{"key":"A","state":"failed"}`))
	fmsg, _ := SealedReplyMessage(o.b, reqA, to, fail)
	if VerifySealedReply(pub, o.b, reqA, to, fail, ed25519.Sign(hostKey, fmsg)) {
		t.Fatal("a reply signed by another key verified")
	}
	flipped := append([]byte(nil), sealed...)
	flipped[OpReplyLen-1] ^= 1
	if VerifySealedReply(pub, o.b, reqA, to, flipped, sig) {
		t.Fatal("an altered reply verified")
	}
}

// Each part of the binding keys the seal: what was sealed for one control plane, machine, machine
// key or secret opens under no other.
func TestOperationSealBinding(t *testing.T) {
	o := newOpFixture(t)
	req := o.seal(t, o.createDoc("K", "/"))
	reply, err := testSecret.SealReply(o.b, req, []byte(`{"state":"succeeded"}`))
	if err != nil {
		t.Fatal(err)
	}
	for name, mod := range map[string]func(*OpBinding){
		"origin":      func(b *OpBinding) { b.CPOrigin = "https://other.example" },
		"machine":     func(b *OpBinding) { b.MachineID = "m_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ" },
		"key version": func(b *OpBinding) { b.KeyVersion++ },
		"epoch":       func(b *OpBinding) { b.Epoch++ },
	} {
		b := o.b
		mod(&b)
		if _, err := testSecret.OpenRequest(b, req); err == nil {
			t.Errorf("a request opened under another %s", name)
		}
		if _, err := testSecret.OpenReply(b, req, reply); err == nil {
			t.Errorf("a reply opened under another %s", name)
		}
	}
	if _, err := testSecret.SealRequest(OpBinding{CPOrigin: o.b.CPOrigin, MachineID: o.b.MachineID, KeyVersion: 1}, nil); err == nil {
		t.Fatal("sealed with no epoch")
	}
	// Never the same nonce twice: the same document seals to other bytes each time.
	a, b := o.seal(t, o.createDoc("K", "/")), o.seal(t, o.createDoc("K", "/"))
	if bytes.Equal(a[:12], b[:12]) || bytes.Equal(a, b) {
		t.Fatal("two seals of one document share a nonce")
	}
	r1, _ := testSecret.SealReply(o.b, req, []byte(`{"state":"succeeded"}`))
	r2, _ := testSecret.SealReply(o.b, req, []byte(`{"state":"succeeded"}`))
	if bytes.Equal(r1[:12], r2[:12]) {
		t.Fatal("two replies share a nonce")
	}
}

// The padding is exact: a document of the longest length opens, and any byte after it that is
// not zero, or a length past the end, does not.
func TestOperationUnpadIsStrict(t *testing.T) {
	full := make([]byte, 16)
	full[3] = 12
	for i := 4; i < 16; i++ {
		full[i] = 'x'
	}
	if p, err := unpad(full); err != nil || len(p) != 12 {
		t.Fatalf("the longest document: %q %v", p, err)
	}
	for name, p := range map[string][]byte{
		"length past the end": {0, 0, 0, 13, 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x'},
		"a byte after it":     {0, 0, 0, 2, 'x', 'x', 0, 0, 0, 0, 0, 0, 0, 0, 0, 1},
		"a huge length":       {0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0},
		"no length":           {0, 0, 0},
	} {
		if _, err := unpad(p); err == nil {
			t.Errorf("%s: opened", name)
		}
	}
}

// The window at its edges: the oldest value it still holds may be taken once, one older never; a
// jump of exactly the window's width forgets every value below it.
func TestOpCounterWindowEdges(t *testing.T) {
	w, ok := OpCounter{}.Take(100)
	if !ok {
		t.Fatal("first")
	}
	if _, ok := w.Take(100 - OpCounterWindow); ok {
		t.Fatal("a value one past the window taken")
	}
	w2, ok := w.Take(100 - OpCounterWindow + 1)
	if !ok {
		t.Fatal("the oldest value in the window refused")
	}
	if _, ok := w2.Take(100 - OpCounterWindow + 1); ok {
		t.Fatal("the oldest value taken twice")
	}
	w3, ok := w2.Take(100 + OpCounterWindow)
	if !ok || w3.Window != 1 {
		t.Fatalf("a jump of the window's width: %+v %v", w3, ok)
	}
	if _, ok := w3.Take(100); ok {
		t.Fatal("a value the jump left behind taken")
	}
	w4, ok := w3.Take(101)
	if !ok || w4.Max != 100+OpCounterWindow {
		t.Fatalf("the newest value below the max: %+v %v", w4, ok)
	}
	if _, ok := w4.Take(0); ok {
		t.Fatal("zero taken")
	}
	top, ok := OpCounter{}.Take(1<<64 - 1)
	if !ok {
		t.Fatal("the largest counter")
	}
	if _, ok := top.Take(1<<64 - 1); ok {
		t.Fatal("the largest counter taken twice")
	}
}

// A grant of a share runs only on a session that carries sharing, which no production session
// does until guests can prove who they are.
func TestShareGrantNeedsSharing(t *testing.T) {
	o := newOpFixture(t)
	doc := `{"key":"K","kind":"share.grant","target":{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{}}`
	if _, err := o.send(t, doc); err != nil {
		t.Fatalf("on a sharing session: %v", err)
	}
	s := *o.h.v.session
	s.Sharing = false
	o.h.v.SetSession(s)
	if _, err := o.send(t, doc); reasonOf(err) != string(ReasonScope) {
		t.Fatalf("without sharing: %v", err)
	}
}
