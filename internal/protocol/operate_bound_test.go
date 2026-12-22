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
// either. Both are refused once the request is opened, so the browser hears a signed answer.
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
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", bare), bare); reasonOf(err) != string(ReasonOperation) {
		t.Fatalf("an end left out: %v", err)
	}
	if _, err := o.send(t, `{"key":"K","kind":"terminal.stop","not_after":"soon","target":{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{}}`); reasonOf(err) != string(ReasonOperation) {
		t.Fatalf("an end that is not a time: %v", err)
	}
}

// Which refusals come before the request is opened, and so are answered by nobody, and which
// after, and so are answered sealed and signed.
func TestOperationRefusalOpened(t *testing.T) {
	o := newOpFixture(t)
	opened := func(err error) bool {
		var re *RejectError
		return errors.As(err, &re) && re.Opened
	}
	doc := o.createDoc("K", "/")
	req := o.seal(t, doc)
	p := o.permit(t, o.owner(), "K", req)
	if _, err := o.h.v.VerifyOperationRequest(p, req); err != nil {
		t.Fatal(err)
	}
	if _, err := o.h.v.VerifyOperationRequest(p, req); reasonOf(err) != string(ReasonReplay) || opened(err) {
		t.Fatalf("a permit used twice: %v", err)
	}
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, "u_01JDX5Q0Z8K3M4N5P6R7S8T9GB", "K", req), req); err == nil || opened(err) {
		t.Fatalf("a guest's permit: %v", err)
	}
	// Sealed under another secret: the permit holds, the bytes do not open.
	var km MachineSecret
	_, _ = rand.Read(km[:])
	other, _ := km.SealRequest(o.b, []byte(o.ended(doc)))
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "K", other), other); !opened(err) {
		t.Fatalf("does not open: %v", err)
	}
	req2 := o.seal(t, doc)
	if _, err := o.h.v.VerifyOperationRequest(o.permit(t, o.owner(), "other", req2), req2); !opened(err) {
		t.Fatalf("key not the permit's: %v", err)
	}
	// A machine added again has a new secret: what was sealed under the one before no longer opens.
	cfg := o.h.v.cfg
	cfg.Secret, cfg.SecretEpoch = km, o.b.Epoch+1
	v, err := NewPermitVerifier(cfg)
	if err != nil {
		t.Fatal(err)
	}
	v.SetSession(*o.h.v.session)
	req3, _ := testSecret.SealRequest(o.b, []byte(fmt.Sprintf(`{"key":"K","not_after":%d,"kind":"terminal.stop","target":{"kind":"terminal","id":"trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},"args":{}}`, o.notAfter())))
	if _, err := v.VerifyOperationRequest(o.permit(t, o.owner(), "K", req3), req3); !opened(err) {
		t.Fatalf("a request under the replaced secret: %v", err)
	}
}

// The owner's permit for the machine names the one-time key the secret is sealed to; the
// machine seals it to that key and no other.
func TestSecretRequest(t *testing.T) {
	o := newOpFixture(t)
	sb := o.h.v.SecretBinding()
	permit := func(epk []byte) []byte {
		h := SecretRequestHash(epk)
		return o.permitHash(t, o.owner(), "S", h, o.machine(), ActMachineOperate)
	}
	priv, _ := ecdh.P256().GenerateKey(rand.Reader)
	epk := priv.PublicKey().Bytes()
	p := permit(epk)
	if err := o.h.v.VerifySecretRequest(p, epk); err != nil {
		t.Fatalf("the owner's browser: %v", err)
	}
	if err := o.h.v.VerifySecretRequest(p, epk); reasonOf(err) != string(ReasonReplay) {
		t.Fatalf("one permit twice: %v", err)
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
		{"another key under the browser's permit", ReasonOperation, func() error {
			return o.h.v.VerifySecretRequest(permit(epk), hostEPK)
		}},
		{"a guest's permit", ReasonPrincipal, func() error {
			h := SecretRequestHash(epk)
			return o.h.v.VerifySecretRequest(o.permitHash(t, "u_01JDX5Q0Z8K3M4N5P6R7S8T9GB", "S", h, o.machine(), ActMachineOperate), epk)
		}},
		{"a permit for another act", ReasonScope, func() error {
			h := SecretRequestHash(epk)
			p := o.permitHash(t, o.owner(), "S", h, "trm_01ARZ3NDEKTSV4RRFFQ69G5FAV", ActShareGrant)
			return o.h.v.VerifySecretRequest(p, epk)
		}},
		{"not a key", ReasonSize, func() error { return o.h.v.VerifySecretRequest(permit(epk), epk[:64]) }},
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
	r := SecretReply{SecretBinding: sb, Epoch: 1, Key: [SecretKeyLen]byte(epk), Sealed: sealed}
	msg, _ := r.Encode()
	sig := ed25519.Sign(mk, msg)
	if !r.Verify(pub, sig) {
		t.Fatal("the machine's answer refused")
	}
	for name, mod := range map[string]func(*SecretReply){
		"epoch":   func(r *SecretReply) { r.Epoch = 0 },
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
// by an exact ID.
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
}

// A key asked with that is no point on the curve is refused before the permit is weighed.
func TestSecretRequestKeyIsAPoint(t *testing.T) {
	o := newOpFixture(t)
	epk := make([]byte, SecretKeyLen)
	epk[0] = 4
	epk[64] = 1
	sp := o.permitHash(t, o.owner(), "S", SecretRequestHash(epk), o.machine(), ActMachineOperate)
	err := o.h.v.VerifySecretRequest(sp, epk)
	var re *RejectError
	if !errors.As(err, &re) || re.Reason != ReasonOperation || !strings.Contains(re.Detail, "point") {
		t.Fatalf("an off-curve key: %v", err)
	}
}

// The secret's messages as the shared vectors have them, which the dashboard checks too.
func TestSecretVectors(t *testing.T) {
	var raw struct {
		Secret map[string]any `json:"secret"`
	}
	readVectorFile(t, "sealed-v1-vectors.json", &raw)
	str := func(k string) string { s, _ := raw.Secret[k].(string); return s }
	num := func(k string) uint64 { n, _ := raw.Secret[k].(float64); return uint64(n) }
	b := SecretBinding{CPOrigin: str("cp_origin"), MachineID: str("machine_id"), KeyVersion: uint32(num("key_version"))}
	epoch := uint32(num("epoch"))
	epk := [SecretKeyLen]byte(unhex(t, str("epk_hex")))
	if h := SecretRequestHash(epk[:]); hex.EncodeToString(h[:]) != str("rqh_hex") {
		t.Fatal("request hash")
	}
	sealed, err := base64.RawURLEncoding.DecodeString(str("sealed_b64"))
	if err != nil {
		t.Fatal(err)
	}
	pub := unhex(t, str("machine_pub_hex"))
	reply := SecretReply{SecretBinding: b, Epoch: epoch, Key: epk, Sealed: sealed}
	if rm, err := reply.Encode(); err != nil || hex.EncodeToString(rm) != str("reply_message_hex") || !reply.Verify(pub, unhex(t, str("reply_sig_hex"))) {
		t.Fatalf("reply message: %x %v", rm, err)
	}
	priv, err := ecdh.P256().NewPrivateKey(unhex(t, str("epk_d_hex")))
	if err != nil {
		t.Fatal(err)
	}
	if km, err := OpenSecret(priv, b, epoch, sealed); err != nil || hex.EncodeToString(km[:]) != str("km_hex") {
		t.Fatalf("opened: %v", err)
	}
}

func TestLockBoxVectors(t *testing.T) {
	type box struct {
		Plain  string `json:"plain_hex"`
		Sealed string `json:"sealed_hex"`
	}
	var raw struct {
		Lock struct {
			CPOrigin   string `json:"cp_origin"`
			MachineID  string `json:"machine_id"`
			KeyVersion uint32 `json:"key_version"`
			LockD      string `json:"lock_key_d_hex"`
			Shown      box    `json:"shown"`
			Take       box    `json:"take"`
			AskD       string `json:"epk_d_hex"`
			From       uint32 `json:"from"`
			Request    string `json:"request_hex"`
			Hash       string `json:"rqh_hex"`
			Report     box    `json:"report"`
			Message    string `json:"report_message_hex"`
			MachinePub string `json:"machine_pub_hex"`
			Sig        string `json:"report_sig_hex"`
		} `json:"lock"`
	}
	readVectorFile(t, "sealed-v1-vectors.json", &raw)
	v := raw.Lock
	b := SecretBinding{CPOrigin: v.CPOrigin, MachineID: v.MachineID, KeyVersion: v.KeyVersion}
	for name, c := range map[string]struct {
		d    string
		box  box
		open func(SecretBinding, *ecdh.PrivateKey, []byte) ([]byte, error)
	}{
		"shown":  {v.LockD, v.Shown, OpenLockShown},
		"take":   {v.LockD, v.Take, OpenLockTake},
		"report": {v.AskD, v.Report, OpenLockReport},
	} {
		key, err := ecdh.P256().NewPrivateKey(unhex(t, c.d))
		if err != nil {
			t.Fatal(err)
		}
		if got, err := c.open(b, key, unhex(t, c.box.Sealed)); err != nil || hex.EncodeToString(got) != c.box.Plain {
			t.Errorf("%s: %x %v", name, got, err)
		}
	}
	request, sealed := unhex(t, v.Request), unhex(t, v.Report.Sealed)
	if r, err := ParseLockRequest(request); err != nil || r.From != v.From || hex.EncodeToString(r.Encode()) != v.Request {
		t.Errorf("request: %+v %v", r, err)
	}
	if h := LockRequestHash(request); hex.EncodeToString(h[:]) != v.Hash {
		t.Error("request hash")
	}
	if m, err := LockReportMessage(b, request, sealed); err != nil || hex.EncodeToString(m) != v.Message {
		t.Errorf("report message: %x %v", m, err)
	}
	if !VerifyLockReport(unhex(t, v.MachinePub), b, request, sealed, unhex(t, v.Sig)) {
		t.Error("report signature")
	}
}
