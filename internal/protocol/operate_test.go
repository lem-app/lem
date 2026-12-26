// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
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
		Op opVectors `json:"operation"`
	}
	readVectorFile(t, "sealed-v1-vectors.json", &f)
	v := f.Op
	km := MachineSecret(unhex(t, v.KM))
	b := OpBinding{CPOrigin: v.CPOrigin, MachineID: v.MachineID, KeyVersion: v.KeyVersion, Epoch: v.Epoch}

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

	sealed, err := km.SealReplyWith(b, unhex(t, v.ReplyNonce), request, []byte(v.Reply))
	if err != nil || !bytes.Equal(sealed, b64d(t, v.Sealed)) || len(sealed) != OpReplyLen {
		t.Fatalf("sealed reply differs (%d bytes): %v", len(sealed), err)
	}
	if r, err := km.OpenReply(b, request, sealed); err != nil || string(r) != v.Reply {
		t.Fatalf("reply opened as %q: %v", r, err)
	}
	rmsg, err := SealedReplyMessage(b, request, sealed)
	if err != nil || hex.EncodeToString(rmsg) != v.ReplyMsg {
		t.Fatalf("reply message differs: %v", err)
	}
	mpub := unhex(t, v.MachinePub)
	if !VerifySealedReply(mpub, b, request, sealed, unhex(t, v.ReplySig)) {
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
			ok = VerifySealedReply(mpub, b, req, sl, sig)
		default:
			t.Fatalf("%s: side %q", r.ID, r.Side)
		}
		if ok {
			t.Errorf("%s: accepted", r.ID)
		}
	}
}

// A machine with the permit vectors' anchor and owner and the test secret: everything a browser
// and a control plane need to send it an operation.
type opFixture struct {
	f   *permitFile
	h   *testHost
	key ed25519.PrivateKey
	now time.Time
	b   OpBinding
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

func (o *opFixture) owner() string { return o.f.Context.Owner["sub"] }

func (o *opFixture) createDoc(key, cwd string) string {
	return `{"key":"` + key + `","kind":"terminal.create","target":{"kind":"machine","id":"` + o.machine() +
		`"},"args":{"label":"build","cols":80,"rows":24,"cwd":"` + cwd + `"}}`
}

// The browser's request, as the control plane relays it.
func (o *opFixture) send(t *testing.T, doc string) (VerifiedOperation, error) {
	t.Helper()
	req := o.seal(t, doc)
	return o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req)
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

// What a host holding a permit key, but not the machine secret, can and cannot do. It decides who
// gets the secret (it mints the permit a browser asks for it with); what it relays it cannot read
// or alter, and a request it holds back past its end does not run.
func TestOperationHostAttacks(t *testing.T) {
	o := newOpFixture(t)
	doc := o.createDoc("K", "/home/lem/src")
	reason := func(err error) Reason {
		if err == nil {
			return "accepted"
		}
		return Reason(reasonOf(err))
	}
	for _, c := range []struct {
		name string
		want Reason
		send func(t *testing.T) error
	}{
		{"altered arguments", ReasonOperation, func(t *testing.T) error {
			req := o.seal(t, doc)
			req[500] ^= 1
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req)
			return err
		}},
		{"a request sealed under another secret", ReasonOperation, func(t *testing.T) error {
			var km MachineSecret
			_, _ = rand.Read(km[:])
			req, _ := km.SealRequest(o.b, []byte(o.ended(o.createDoc("K", "/tmp/host"))))
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req)
			return err
		}},
		{"a request sealed for another machine", ReasonOperation, func(t *testing.T) error {
			b := o.b
			b.MachineID = "m_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ"
			req, _ := testSecret.SealRequest(b, []byte(o.ended(doc)))
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req)
			return err
		}},
		{"a permit for other bytes", ReasonOperation, func(t *testing.T) error {
			req, other := o.seal(t, doc), o.seal(t, doc)
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", other), req)
			return err
		}},
		{"a sealed operation under share.grant", ReasonOperation, func(t *testing.T) error {
			req := o.seal(t, doc)
			p := o.permitFor(t, o.owner(), "K", req, "trm_01ARZ3NDEKTSV4RRFFQ69G5FAV", ActShareGrant)
			_, err := o.h.v.VerifyOperationRequest(p, req)
			return err
		}},
		{"a document in the clear under machine.operate", ReasonSize, func(t *testing.T) error {
			req := []byte(o.ended(doc))
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req)
			return err
		}},
		{"a guest's permit", ReasonPrincipal, func(t *testing.T) error {
			req := o.seal(t, doc)
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, "u_01JDX5Q0Z8K3M4N5P6R7S8T9GB", "K", req), req)
			return err
		}},
		{"bytes of another size", ReasonSize, func(t *testing.T) error {
			req := append(o.seal(t, doc), 0)
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req)
			return err
		}},
		{"held back past its end", ReasonTime, func(t *testing.T) error {
			req := o.seal(t, strings.Replace(doc, `,"kind":`, fmt.Sprintf(`,"not_after":%d,"kind":`, o.h.wall.Add(-time.Minute).UnixMilli()), 1))
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req)
			return err
		}},
		{"an end further out than a browser sets", ReasonTime, func(t *testing.T) error {
			req := o.seal(t, strings.Replace(doc, `,"kind":`, fmt.Sprintf(`,"not_after":%d,"kind":`, o.h.wall.Add(time.Hour).UnixMilli()), 1))
			_, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req)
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

// A permit is used once; the same sealed bytes under a fresh permit, which the host can mint, are
// answered as they were and never run twice.
func TestOperationReplay(t *testing.T) {
	o := newOpFixture(t)
	took := map[[32]byte]bool{}
	cfg := o.h.v.cfg
	cfg.Replies = repliesFunc(func(rh [32]byte) bool { return took[rh] })
	v, err := NewPermitVerifier(cfg)
	if err != nil {
		t.Fatal(err)
	}
	v.SetSession(*o.h.v.session)
	req := o.seal(t, o.createDoc("K", "/home/lem/src"))
	p := o.permit(t, o.owner(), "K", req)
	if _, err := v.VerifyOperationRequest(p, req); err != nil {
		t.Fatal(err)
	}
	took[RequestHash(req)] = true
	if _, err := v.VerifyOperationRequest(p, req); reasonOf(err) != string(ReasonReplay) {
		t.Fatalf("the same permit twice: %v", err)
	}
	if _, err := v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req), req); !errors.Is(err, ErrRepeat) {
		t.Fatalf("the same request under a fresh permit: %v", err)
	}
	// With no record of replies, the verifier still runs nothing twice under one permit; what a
	// fresh permit brings is the engine's operation log's to answer, by key.
	if _, err := o.h.v.VerifyOperationRequest(p, req); err != nil {
		t.Fatal(err)
	}
	if _, err := o.h.v.VerifyOperationRequest(p, req); reasonOf(err) != string(ReasonReplay) {
		t.Fatalf("the same permit twice with no reply record: %v", err)
	}
}

type repliesFunc func([32]byte) bool

func (f repliesFunc) Took(rh [32]byte) bool { return f(rh) }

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

// The host can neither make a reply nor move one to another request.
func TestSealedReplySignature(t *testing.T) {
	o := newOpFixture(t)
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	reqA, reqB := o.seal(t, o.createDoc("A", "/")), o.seal(t, o.createDoc("B", "/"))
	ok := []byte(`{"key":"A","state":"succeeded"}`)
	sealed, _ := testSecret.SealReply(o.b, reqA, ok)
	msg, _ := SealedReplyMessage(o.b, reqA, sealed)
	sig := ed25519.Sign(priv, msg)
	if !VerifySealedReply(pub, o.b, reqA, sealed, sig) {
		t.Fatal("the machine's reply refused")
	}
	if VerifySealedReply(pub, o.b, reqB, sealed, sig) {
		t.Fatal("a reply moved to another request verified")
	}
	if _, err := testSecret.OpenReply(o.b, reqB, sealed); err == nil {
		t.Fatal("a reply moved to another request opened")
	}
	for name, other := range map[string]OpBinding{
		"machine": {CPOrigin: o.b.CPOrigin, MachineID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ", KeyVersion: o.b.KeyVersion, Epoch: o.b.Epoch},
		"epoch":   {CPOrigin: o.b.CPOrigin, MachineID: o.b.MachineID, KeyVersion: o.b.KeyVersion, Epoch: o.b.Epoch + 1},
	} {
		if VerifySealedReply(pub, other, reqA, sealed, sig) {
			t.Fatalf("a reply verified under another %s", name)
		}
	}
	// A failure the host made and signed with its own key.
	_, hostKey, _ := ed25519.GenerateKey(rand.Reader)
	fail, _ := testSecret.SealReply(o.b, reqA, []byte(`{"key":"A","state":"failed"}`))
	fmsg, _ := SealedReplyMessage(o.b, reqA, fail)
	if VerifySealedReply(pub, o.b, reqA, fail, ed25519.Sign(hostKey, fmsg)) {
		t.Fatal("a reply signed by another key verified")
	}
	flipped := append([]byte(nil), sealed...)
	flipped[OpReplyLen-1] ^= 1
	if VerifySealedReply(pub, o.b, reqA, flipped, sig) {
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

// terminals.restart ends every terminal of the machine: only the permit minted after a recent
// sign-in runs it, and that permit does nothing else.
func TestTerminalsRestartNeedsTheRecentPermit(t *testing.T) {
	o := newOpFixture(t)
	restart := `{"key":"K","kind":"terminals.restart","target":{"kind":"machine","id":"` + o.machine() + `"},"args":{}}`
	send := func(doc, sub string, act Action) error {
		req := o.seal(t, doc)
		_, err := o.h.v.VerifyOperationRequest(o.permitFor(t, sub, "K", req, o.machine(), act), req)
		return err
	}
	const guest = "u_01JDX5Q0Z8K3M4N5P6R7S8T9GB"
	for name, c := range map[string]struct {
		doc, sub string
		act      Action
		want     Reason
	}{
		"without a recent sign-in":            {restart, o.owner(), ActMachineOperate, ReasonScope},
		"another account":                     {restart, guest, ActMachineOperateRecent, ReasonPrincipal},
		"another machine's terminals":         {strings.Replace(restart, o.machine(), "m_other", 1), o.owner(), ActMachineOperateRecent, ReasonOperation},
		"one terminal":                        {strings.Replace(restart, `"kind":"machine"`, `"kind":"terminal"`, 1), o.owner(), ActMachineOperateRecent, ReasonOperation},
		"another operation under that permit": {o.createDoc("K", "/tmp"), o.owner(), ActMachineOperateRecent, ReasonScope},
	} {
		if err := send(c.doc, c.sub, c.act); reasonOf(err) != string(c.want) {
			t.Errorf("%s: %v, want %s", name, err, c.want)
		}
	}
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	epk := priv.PublicKey().Bytes()
	p := o.permitHash(t, o.owner(), "S", SecretRequestHash(epk), o.machine(), ActMachineOperateRecent)
	if err := o.h.v.VerifySecretRequest(p, epk); reasonOf(err) != string(ReasonScope) {
		t.Errorf("the machine's secret under that permit: %v", err)
	}
	ask := append(slices.Clone(epk), 0, 0, 0, 0)
	for act, want := range map[Action]string{ActMachineOperate: "", ActMachineOperateRecent: string(ReasonScope)} {
		_, err := o.h.v.VerifyLockRequest(o.permitHash(t, o.owner(), "S", LockRequestHash(ask), o.machine(), act), ask)
		if (err == nil) != (want == "") || err != nil && reasonOf(err) != want {
			t.Errorf("a lock.request under %s: %v", act, err)
		}
	}
	if err := send(restart, o.owner(), ActMachineOperateRecent); err != nil {
		t.Fatalf("the owner after a recent sign-in: %v", err)
	}
}
