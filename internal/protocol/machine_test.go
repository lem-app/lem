// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"
)

type machineFile struct {
	Keys struct {
		Anchor struct {
			Kid  string `json:"kid"`
			Seed string `json:"seed_hex"`
			Pub  string `json:"pub_hex"`
		} `json:"anchor"`
		Requester struct {
			Seed string `json:"seed_hex"`
			Pub  string `json:"pub_hex"`
		} `json:"requester"`
	} `json:"keys"`
	KeyID []struct {
		ID    string `json:"id"`
		Alg   string `json:"alg"`
		Pub   string `json:"pub_hex"`
		OK    bool   `json:"ok"`
		KeyID string `json:"key_id"`
	} `json:"key_id"`
	Messages   []messageCase       `json:"messages"`
	Connection []machinePermitCase `json:"connection"`
	Operation  []machinePermitCase `json:"operation"`
}

type machinePermitCase struct {
	ID         string `json:"id"`
	Token      string `json:"token"`
	Payload    string `json:"payload_json"`
	OK         bool   `json:"ok"`
	Reason     string `json:"reason"`
	SignedByGo bool   `json:"signed_by_go"`
	Scope      struct {
		Kind   Kind   `json:"kind"`
		ID     string `json:"id"`
		Action Action `json:"action"`
	} `json:"scope"`
}

func loadMachine(t testing.TB) *machineFile {
	var f machineFile
	readVectorFile(t, "machine-v1-vectors.json", &f)
	return &f
}

func TestMachineKeyVectors(t *testing.T) {
	for _, c := range loadMachine(t).KeyID {
		k, err := ParseMachineKey(c.Alg, unhex(t, c.Pub))
		if (err == nil) != c.OK {
			t.Errorf("%s: %v, want ok %v", c.ID, err, c.OK)
			continue
		}
		if id := k.ID(); c.OK && EncodeBase64URL(id[:]) != c.KeyID {
			t.Errorf("%s: key ID %s, want %s", c.ID, EncodeBase64URL(id[:]), c.KeyID)
		}
	}
}

// RFC 8037, appendix A.3.
func TestKeyIDIsTheJWKThumbprint(t *testing.T) {
	pub, err := DecodeBase64URL("11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo")
	if err != nil {
		t.Fatal(err)
	}
	k, err := ParseMachineKey(KeyAlgEd25519, pub)
	if err != nil {
		t.Fatal(err)
	}
	if id := k.ID(); EncodeBase64URL(id[:]) != "kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k" {
		t.Fatalf("key ID %s", EncodeBase64URL(id[:]))
	}
}

func TestMachineKeyBounds(t *testing.T) {
	size := func(alg string, n int) error { _, err := ParseMachineKey(alg, make([]byte, n)); return err }
	var fe *FieldError
	for name, err := range map[string]error{
		"a label of 33":        size(strings.Repeat("A", 33), 32),
		"a label with a space": size("ML DSA", 32),
		"a label with a line":  size("Ed25519\n", 32),
		"a key of 4097":        size("ML-DSA-87", 4097),
	} {
		if !errors.As(err, &fe) {
			t.Errorf("%s: %v, want it refused for its form", name, err)
		}
	}
	for name, err := range map[string]error{
		"a label of 32": size(strings.Repeat("A", 32), 32),
		"a key of 4096": size("ML-DSA-87", 4096),
	} {
		if !errors.Is(err, ErrKeyAlg) {
			t.Errorf("%s: %v, want it refused as not implemented", name, err)
		}
	}
}

func TestMachineProofVectors(t *testing.T) {
	f := loadMachine(t)
	priv := ed25519.NewKeyFromSeed(unhex(t, f.Keys.Requester.Seed))
	for _, c := range f.Messages {
		b, err := encodeMessage(c)
		if (err == nil) != c.OK {
			t.Errorf("%s: %v, want ok %v", c.ID, err, c.OK)
			continue
		}
		if got := hex.EncodeToString(b); got != c.Hex {
			t.Errorf("%s: %s, want %s", c.ID, got, c.Hex)
		}
		if got := hex.EncodeToString(ed25519.Sign(priv, b)); c.OK && got != c.Signature {
			t.Errorf("%s: signature %s, want %s", c.ID, got, c.Signature)
		}
	}
}

func TestMachinePermitVectors(t *testing.T) {
	f := loadMachine(t)
	anchors, err := NewAnchorSet(map[string][]byte{f.Keys.Anchor.Kid: unhex(t, f.Keys.Anchor.Pub)})
	if err != nil {
		t.Fatal(err)
	}
	read := func(typ, token string) (Scope, *RejectError) {
		jws, rerr := verifyJWS([]byte(token), typ, anchors)
		if rerr != nil {
			return Scope{}, rerr
		}
		if typ == TypOperation {
			c, rerr := parseOperationClaims(jws.payload)
			if rerr != nil {
				return Scope{}, rerr
			}
			return c.scope(typ)
		}
		c, rerr := parseConnectionClaims(jws.payload)
		if rerr != nil {
			return Scope{}, rerr
		}
		return c.scope(typ)
	}
	check := func(typ string, cases []machinePermitCase) {
		for _, c := range cases {
			s, rerr := read(typ, c.Token)
			switch {
			case !c.OK && (rerr == nil || string(rerr.Reason) != c.Reason):
				t.Errorf("%s: %+v, want reason %q", c.ID, rerr, c.Reason)
			case c.OK && rerr != nil:
				t.Errorf("%s: %+v", c.ID, rerr)
			case c.OK && (s.Resource != Ref{Kind: c.Scope.Kind, ID: c.Scope.ID} || len(s.Actions) != 1 || s.Actions[0] != c.Scope.Action):
				t.Errorf("%s: scope %+v, want %+v", c.ID, s, c.Scope)
			}
		}
	}
	check(TypConnection, f.Connection)
	check(TypOperation, f.Operation)

	key := ed25519.NewKeyFromSeed(unhex(t, f.Keys.Anchor.Seed))
	signed := 0
	for _, c := range f.Connection {
		if !c.SignedByGo {
			continue
		}
		signed++
		var claims ConnectionClaims
		if err := json.Unmarshal([]byte(c.Payload), &claims); err != nil {
			t.Fatal(err)
		}
		tok, err := SignConnectionPermit(claims, time.Unix(claims.IssuedAt, 0), f.Keys.Anchor.Kid, key)
		if err != nil || tok != c.Token {
			t.Errorf("%s: signed as %s, %v", c.ID, tok, err)
		}
	}
	if signed != 1 {
		t.Fatalf("%d vectors signed by Go, want 1", signed)
	}
}

func (g *guestFixture) machineClaims() ConnectionClaims {
	c := g.base
	c.Version, c.SessionID, c.Resource, c.Action = PermitVersionMachine, "", testService, ActServiceConnect
	c.Grant, c.RequesterMachine, c.RequesterKeyVersion = testMachineGrant, testRequester, 2
	return c
}

const (
	testRequester    = "m_01JDX5Q0Z8K3M4N5P6R7S8T9RQ"
	testService      = "svc_01JDX5Q0Z8K3M4N5P6R7S8T9SV"
	testMachineGrant = "mgr_01JDX5Q0Z8K3M4N5P6R7S8T9GR"
)

func TestSignerRefusesAMalformedMachinePermit(t *testing.T) {
	g := newGuestFixture(t)
	sign := func(c ConnectionClaims) error {
		_, err := SignConnectionPermit(c, g.now, g.kid, g.key)
		return err
	}
	if err := sign(g.machineClaims()); err != nil {
		t.Fatal(err)
	}
	for name, mut := range map[string]func(*ConnectionClaims){
		"with a sign-in":        func(c *ConnectionClaims) { c.SessionID = g.base.SessionID },
		"no requester":          func(c *ConnectionClaims) { c.RequesterMachine = "" },
		"no key version":        func(c *ConnectionClaims) { c.RequesterKeyVersion = 0 },
		"no grant":              func(c *ConnectionClaims) { c.Grant = "" },
		"a share":               func(c *ConnectionClaims) { c.Grant = shareA },
		"a terminal":            func(c *ConnectionClaims) { c.Resource, c.Action = g.base.Resource, ActTerminalAttach },
		"the owner's, with rqm": func(c *ConnectionClaims) { *c = g.base; c.RequesterMachine = testRequester },
		"the owner's, with rqv": func(c *ConnectionClaims) { *c = g.base; c.RequesterKeyVersion = 2 },
		"the owner's":           func(c *ConnectionClaims) { *c = g.base; c.Resource, c.Action = testService, ActServiceConnect },
	} {
		c := g.machineClaims()
		mut(&c)
		if sign(c) == nil {
			t.Errorf("%s: minted", name)
		}
	}
}

// Nothing is wrong with the permit but that this engine lets no machine in: for want of the
// service, and with the service there.
func TestMachinePermitIsNotAdmitted(t *testing.T) {
	g := newGuestFixture(t)
	refused := func(name string, want RejectError) {
		t.Helper()
		for whose, sub := range map[string]string{"the owner's": g.base.Subject, "another's": otherSub} {
			c := g.machineClaims()
			c.Subject = sub
			_, err := g.verify(t, c)
			var re *RejectError
			if !errors.As(err, &re) || *re != want {
				t.Errorf("%s, %s: %+v, want %+v", name, whose, re, want)
			}
		}
	}
	refused("no such service", RejectError{Reason: ReasonResource, Detail: "no such resource"})
	g.h.res[Ref{Kind: KindService, ID: testService}] = true
	refused("the service exists", RejectError{Reason: ReasonPrincipal, Detail: "this engine admits no machine"})
}

func TestMachineIsNotItsOwner(t *testing.T) {
	g := newGuestFixture(t)
	c := g.machineClaims()
	p := grantFrom(c.principal(), c.PermitClaims, Scope{}).Principal
	if p.Machine != testRequester || p == g.h.v.Owner() {
		t.Fatalf("a machine's principal %+v, the owner's %+v", p, g.h.v.Owner())
	}
	p.Machine = ""
	if p != g.h.v.Owner() {
		t.Fatalf("beside the machine, %+v is not the owner's %+v", p, g.h.v.Owner())
	}
}

func TestLinkOperations(t *testing.T) {
	o := newOpFixture(t)
	service, here := Ref{Kind: KindService, ID: testService}, Ref{Kind: KindMachine, ID: o.machine()}
	doc := func(kind Action, target Ref) string {
		return `{"key":"K","kind":"` + string(kind) + `","target":{"kind":"` + string(target.Kind) + `","id":"` + target.ID + `"},"args":{}}`
	}
	send := func(sub string, act Action, d string) (VerifiedOperation, error) {
		req := o.seal(t, d)
		return o.h.v.VerifyOperationRequest(o.permitFor(t, sub, "K", req, o.machine(), act), req)
	}
	for _, c := range []struct {
		kind, act, other Action
		target, wrong    Ref
	}{
		{ActLinkGrant, ActMachineOperateRecent, ActMachineOperate, service, here},
		{ActLinkRenew, ActMachineOperate, ActMachineOperateRecent, service, here},
		{ActLinkRevoke, ActMachineOperate, ActMachineOperateRecent, service, here},
		{ActLinkSet, ActMachineOperate, ActMachineOperateRecent, here, service},
		{ActLinkRemove, ActMachineOperate, ActMachineOperateRecent, here, service},
	} {
		op, err := send(o.owner(), c.act, doc(c.kind, c.target))
		if err != nil {
			t.Errorf("%s: %v", c.kind, err)
		} else if d := op.Document(); d.Kind != c.kind || d.Target != c.target {
			t.Errorf("%s: read as %+v", c.kind, d)
		}
		refused := func(name string, err error, want Reason) {
			t.Helper()
			if reasonOf(err) != string(want) {
				t.Errorf("%s, %s: %v, want %s", c.kind, name, err, want)
			}
		}
		_, err = send(o.owner(), c.other, doc(c.kind, c.target))
		refused("under "+string(c.other), err, ReasonScope)
		_, err = send(otherSub, c.act, doc(c.kind, c.target))
		refused("by a guest", err, ReasonPrincipal)
		for name, target := range map[string]Ref{
			"on the wrong kind": c.wrong,
			"on a terminal":     {Kind: KindTerminal, ID: trmB},
			"on another ID":     {Kind: c.target.Kind, ID: "m_other"},
		} {
			_, err = send(o.owner(), c.act, doc(c.kind, target))
			refused(name, err, ReasonOperation)
		}

		clear := []byte(o.ended(doc(c.kind, c.target)))
		_, err = o.h.v.VerifyOperationRequest(o.permitFor(t, o.owner(), "K", clear, o.machine(), c.act), clear)
		refused("in the clear", err, ReasonSize)
		_, err = o.h.v.VerifyOperationRequest(o.permitFor(t, o.owner(), "K", clear, trmB, ActShareGrant), clear)
		refused("in the clear as a share.grant", err, ReasonOperation)
		if _, rerr := (PermitClaims{Version: PermitVersion, Action: c.kind, Resource: c.target.ID}).scope(TypOperation); rerr == nil || rerr.Reason != ReasonScope {
			t.Errorf("a permit whose action is %s: %+v", c.kind, rerr)
		}
	}
}

// A share is of a terminal or an app: a service takes no person, whoever asks.
func TestServiceIsNotShared(t *testing.T) {
	g := newGuestFixture(t)
	service := Ref{Kind: KindService, ID: testService}
	g.h.res[service] = true
	if rerr := g.h.v.checkGrant(OperationRequest{Kind: ActShareGrant, Target: service}); rerr == nil || rerr.Reason != ReasonOperation {
		t.Errorf("a share.grant of a service: %+v", rerr)
	}
	if _, rerr := (PermitClaims{Version: PermitVersion, Action: ActShareGrant, Resource: testService}).scope(TypOperation); rerr == nil || rerr.Reason != ReasonScope {
		t.Errorf("a permit for a share.grant of a service: %+v", rerr)
	}
}

type peerFixture struct {
	proof PeerProof
	sig   PeerSignature
	priv  ed25519.PrivateKey
}

func newPeerFixture(t testing.TB) peerFixture {
	t.Helper()
	f := loadMachine(t)
	priv := ed25519.NewKeyFromSeed(unhex(t, f.Keys.Requester.Seed))
	key, err := ParseMachineKey(KeyAlgEd25519, priv.Public().(ed25519.PublicKey))
	if err != nil {
		t.Fatal(err)
	}
	p := peerFixture{priv: priv, proof: PeerProof{
		CPOrigin: "https://app.lem.example", CID: "cid", MachineID: "m_host", KeyVersion: 1,
		RequesterMachine: testRequester, RequesterKeyVersion: 2, RequesterKeyAlg: KeyAlgEd25519, RequesterKeyID: key.ID(),
		PermitHash: [32]byte{1}, Grant: testMachineGrant, Resource: testService, Action: ActServiceConnect,
		HostFingerprint: Fingerprint{2}, RequesterFingerprint: Fingerprint{3},
	}}
	p.sig = p.sign(t, priv)
	return p
}

func (p peerFixture) sign(t testing.TB, priv ed25519.PrivateKey) PeerSignature {
	t.Helper()
	msg, err := p.proof.Encode()
	if err != nil {
		t.Fatal(err)
	}
	return PeerSignature{Alg: KeyAlgEd25519, Key: EncodeBase64URL(priv.Public().(ed25519.PublicKey)),
		Sig: EncodeBase64URL(ed25519.Sign(priv, msg))}
}

func TestPeerProofIsForOneConnection(t *testing.T) {
	p := newPeerFixture(t)
	if err := VerifyPeerProof(p.proof, p.sig); err != nil {
		t.Fatal(err)
	}
	for name, mut := range map[string]func(*PeerProof){
		"control plane":         func(m *PeerProof) { m.CPOrigin = "https://other.lem.example" },
		"connection":            func(m *PeerProof) { m.CID = "cid2" },
		"machine asked":         func(m *PeerProof) { m.MachineID = "m_host2" },
		"its key version":       func(m *PeerProof) { m.KeyVersion = 2 },
		"requesting machine":    func(m *PeerProof) { m.RequesterMachine = "m_other" },
		"requester key version": func(m *PeerProof) { m.RequesterKeyVersion = 3 },
		"requester key label":   func(m *PeerProof) { m.RequesterKeyAlg = "ML-DSA-65" },
		"requester key":         func(m *PeerProof) { m.RequesterKeyID[0] ^= 1 },
		"permit":                func(m *PeerProof) { m.PermitHash[0] ^= 1 },
		"grant":                 func(m *PeerProof) { m.Grant = "mgr_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ" },
		"resource":              func(m *PeerProof) { m.Resource = "svc_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ" },
		"action":                func(m *PeerProof) { m.Action = ActTerminalAttach },
		"host certificate":      func(m *PeerProof) { m.HostFingerprint[0] ^= 1 },
		"requester certificate": func(m *PeerProof) { m.RequesterFingerprint[0] ^= 1 },
		"certificates swapped": func(m *PeerProof) {
			m.HostFingerprint, m.RequesterFingerprint = m.RequesterFingerprint, m.HostFingerprint
		},
	} {
		m := p.proof
		mut(&m)
		if err := VerifyPeerProof(m, p.sig); !errors.Is(err, ErrPeerProof) {
			t.Errorf("another %s: %v", name, err)
		}
	}
}

func TestPeerProofIsByThePinnedKey(t *testing.T) {
	p := newPeerFixture(t)
	other := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32))
	pinnedKey := p.sign(t, other)
	pinnedKey.Key = p.sig.Key
	lowOrder := make([]byte, 32)
	lowOrder[0] = 1
	forged := EncodeBase64URL(append(append([]byte{0x58}, bytes.Repeat([]byte{0x66}, 31)...), append([]byte{1}, make([]byte, 31)...)...))
	var fe *FieldError
	for name, c := range map[string]struct {
		s  PeerSignature
		is func(error) bool
	}{
		"nothing":                       {PeerSignature{}, func(err error) bool { return errors.As(err, &fe) }},
		"another key's own":             {p.sign(t, other), func(err error) bool { return errors.Is(err, ErrPeerProof) }},
		"another key's, under this key": {pinnedKey, func(err error) bool { return errors.Is(err, ErrPeerProof) }},
		"no signature":                  {PeerSignature{Alg: p.sig.Alg, Key: p.sig.Key}, func(err error) bool { return errors.Is(err, ErrPeerProof) }},
		"this key under another label":  {PeerSignature{Alg: "ML-DSA-65", Key: p.sig.Key, Sig: p.sig.Sig}, func(err error) bool { return errors.Is(err, ErrKeyAlg) }},
		"a low-order key":               {PeerSignature{Alg: p.sig.Alg, Key: EncodeBase64URL(lowOrder), Sig: forged}, func(err error) bool { return errors.Is(err, ErrPublicKey) }},
		"a key with padding":            {PeerSignature{Alg: p.sig.Alg, Key: p.sig.Key + "=", Sig: p.sig.Sig}, func(err error) bool { return errors.Is(err, ErrBase64) }},
	} {
		if err := VerifyPeerProof(p.proof, c.s); !c.is(err) {
			t.Errorf("%s: %v", name, err)
		}
	}
	for name, n := range map[string]struct{ key, sig, field int }{
		"a key over 4096 bytes":       {4097, 64, 4096},
		"a signature over 8192 bytes": {32, 8193, 8192},
	} {
		s := PeerSignature{Alg: p.sig.Alg, Key: EncodeBase64URL(make([]byte, n.key)), Sig: EncodeBase64URL(make([]byte, n.sig))}
		if err := VerifyPeerProof(p.proof, s); err == nil || !strings.Contains(err.Error(), "over "+strconv.Itoa(n.field)+" bytes") {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func FuzzVerifyPeerProof(f *testing.F) {
	p := newPeerFixture(f)
	f.Add(p.sig.Alg, p.sig.Key, p.sig.Sig)
	f.Add("ML-DSA-65", p.sig.Key, p.sig.Sig)
	f.Fuzz(func(t *testing.T, alg, key, sig string) {
		s := PeerSignature{Alg: alg, Key: key, Sig: sig}
		if VerifyPeerProof(p.proof, s) == nil && s != p.sig {
			t.Fatalf("accepted a forged proof %+v", s)
		}
	})
}
