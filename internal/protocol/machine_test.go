// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"sync"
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

type fakeGrants struct {
	mu sync.Mutex
	m  map[string]MachineGrant
	// Runs once, after the next read.
	afterRead func()
}

func (s *fakeGrants) MachineGrant(id, _ string) (MachineGrant, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	g, ok := s.m[id]
	if f := s.afterRead; f != nil {
		s.afterRead = nil
		f()
	}
	return g, ok
}

func (s *fakeGrants) put(g MachineGrant) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[testMachineGrant] = g
}

func (s *fakeGrants) remove() {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.m, testMachineGrant)
}

// An engine that has all a machine's permit needs: the service, a session with machines and a grant.
type machineFixture struct {
	*guestFixture
	grants *fakeGrants
	grant  MachineGrant
	peer   peerFixture
}

func newMachineFixture(t *testing.T) *machineFixture {
	t.Helper()
	m := &machineFixture{guestFixture: newGuestFixture(t), grants: &fakeGrants{m: map[string]MachineGrant{}}, peer: newPeerFixture(t)}
	service := Ref{Kind: KindService, ID: testService}
	m.h.res[service] = true
	m.h.v.cfg.Grants = m.grants
	m.grant = MachineGrant{ID: testMachineGrant, Machine: testRequester, KeyVersion: 2, KeyAlg: KeyAlgEd25519,
		KeyID: m.peer.proof.RequesterKeyID, Resource: service, NotAfter: m.now.Add(time.Hour)}
	m.grants.put(m.grant)
	m.negotiated(true)
	return m
}

func (m *machineFixture) negotiated(machines bool) {
	m.h.v.mu.Lock()
	s := *m.h.v.session
	m.h.v.mu.Unlock()
	s.Machines = machines
	m.h.v.SetSession(s)
}

// What the requesting machine signs, of its own values and not the lease's.
func (m *machineFixture) proof(l *ConnectionLease) PeerProof {
	return PeerProof{
		CPOrigin: m.f.Context.CPOrigin, CID: l.cid, MachineID: m.f.Context.MachineID, KeyVersion: m.f.Context.KeyVersion,
		RequesterMachine: testRequester, RequesterKeyVersion: 2, RequesterKeyAlg: KeyAlgEd25519, RequesterKeyID: m.peer.proof.RequesterKeyID,
		PermitHash: l.permitHash, Grant: testMachineGrant, Resource: testService, Action: ActServiceConnect,
		RequesterFingerprint: sha256.Sum256(testBrowserCert),
	}
}

func (m *machineFixture) signed(t *testing.T, p PeerProof) *PeerSignature {
	t.Helper()
	s := peerFixture{proof: p}.sign(t, m.peer.priv)
	return &s
}

func (m *machineFixture) pending(t *testing.T) *ConnectionLease {
	t.Helper()
	l, err := m.verify(t, m.machineClaims())
	if err != nil {
		t.Fatal(err)
	}
	return l
}

func (m *machineFixture) connected(t *testing.T) *ConnectionLease {
	t.Helper()
	l := m.pending(t)
	if err := l.AcceptAnswer(m.sdpB, m.signed(t, m.proof(l))); err != nil {
		t.Fatal(err)
	}
	if err := l.CheckPeerCertificate(testBrowserCert); err != nil {
		t.Fatal(err)
	}
	return l
}

// Of the service, a session with machines, a store of grants and the grant in it, each is needed.
func TestMachinePermitIsNotAdmitted(t *testing.T) {
	for name, c := range map[string]struct {
		without func(*machineFixture)
		want    RejectError
	}{
		"no such service":             {func(m *machineFixture) { delete(m.h.res, m.grant.Resource) }, RejectError{Reason: ReasonResource, Detail: "no such resource"}},
		"a session below the version": {func(m *machineFixture) { m.negotiated(false) }, RejectError{Reason: ReasonPrincipal, Detail: "a machine's permit on a session that did not negotiate machines"}},
		"no store of grants":          {func(m *machineFixture) { m.h.v.cfg.Grants = nil }, RejectError{Reason: ReasonPrincipal, Detail: "this engine holds no machine grants"}},
		"no such grant":               {func(m *machineFixture) { m.grants.remove() }, RejectError{Reason: ReasonPrincipal, Detail: "no such machine grant"}},
	} {
		m := newMachineFixture(t)
		m.pending(t).Close()
		c.without(m)
		_, err := m.verify(t, m.machineClaims())
		var re *RejectError
		if !errors.As(err, &re) || *re != c.want {
			t.Errorf("%s: %+v, want %+v", name, re, c.want)
		}
	}
}

func TestMachinePermitIsForItsGrant(t *testing.T) {
	other := Ref{Kind: KindService, ID: "svc_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ"}
	for name, c := range map[string]struct {
		grant  func(*MachineGrant)
		claims func(*ConnectionClaims)
		want   Reason
	}{
		"an ended grant":                {grant: func(g *MachineGrant) { g.NotAfter = g.NotAfter.Add(-time.Hour) }},
		"a grant of another ID":         {grant: func(g *MachineGrant) { g.ID = "mgr_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ" }},
		"another machine's grant":       {grant: func(g *MachineGrant) { g.Machine = "m_other" }},
		"another key version's":         {grant: func(g *MachineGrant) { g.KeyVersion = 3 }},
		"another service's":             {grant: func(g *MachineGrant) { g.Resource = other }},
		"a grant that names a terminal": {grant: func(g *MachineGrant) { g.Resource.Kind = KindTerminal }},
		"a grant there is not":          {claims: func(c *ConnectionClaims) { c.Grant = "mgr_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ" }},
		"another machine":               {claims: func(c *ConnectionClaims) { c.RequesterMachine = "m_other" }},
		"another key version":           {claims: func(c *ConnectionClaims) { c.RequesterKeyVersion = 1 }},
		"another service":               {claims: func(c *ConnectionClaims) { c.Resource = other.ID }},
		"another account's machine":     {claims: func(c *ConnectionClaims) { c.Subject = otherSub }},
		"another tenant's":              {claims: func(c *ConnectionClaims) { c.Tenant = "t_01JDX5Q0Z8K3M4N5P6R7S8T9XX" }, want: ReasonBinding},
	} {
		m := newMachineFixture(t)
		m.h.res[other] = true
		g, cl := m.grant, m.machineClaims()
		if c.grant != nil {
			c.grant(&g)
		}
		if c.claims != nil {
			c.claims(&cl)
		}
		if c.want == "" {
			c.want = ReasonPrincipal
		}
		m.grants.put(g)
		// At the first look: what only the second refuses has used the permit up.
		_, err := m.verify(t, cl)
		var re *RejectError
		if !errors.As(err, &re) || re.Reason != c.want || strings.Contains(re.Detail, "during verification") {
			t.Errorf("%s: %+v, want %s", name, re, c.want)
		}
	}

	m := newMachineFixture(t)
	self := m.grant
	self.Machine = m.base.MachineID()
	m.grants.put(self)
	c := m.machineClaims()
	c.RequesterMachine = self.Machine
	if _, err := m.verify(t, c); reasonOf(err) != string(ReasonPrincipal) {
		t.Errorf("this machine itself: %v", err)
	}

	m = newMachineFixture(t)
	c = m.machineClaims()
	c.CID = EncodeBase64URL(make([]byte, 16))
	permit := m.sign(t, c)
	if _, err := m.h.v.VerifyConnection(permit, ConnBinding{CID: c.CID}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.h.v.VerifyConnection(permit, ConnBinding{CID: c.CID}); reasonOf(err) != string(ReasonReplay) {
		t.Errorf("a permit used twice: %v", err)
	}
	if _, err := m.h.v.VerifyConnection(m.sign(t, c), ConnBinding{CID: c.CID}); reasonOf(err) != string(ReasonReplay) {
		t.Errorf("a cid used twice: %v", err)
	}
}

func TestMachineGrantAdmitsAServiceAlone(t *testing.T) {
	now := time.Unix(1, 0)
	for kind, act := range map[Kind]Action{KindService: ActServiceConnect, KindTerminal: ActTerminalAttach, KindApp: ActAppOpen, KindMachine: ActSessionsList} {
		g := MachineGrant{Machine: testRequester, KeyVersion: 1, Resource: Ref{Kind: kind, ID: "x"}, NotAfter: now.Add(1)}
		if got := g.Admits(testRequester, 1, g.Resource, ActServiceConnect, now); got != (kind == KindService) {
			t.Errorf("%s on a %s: %t", ActServiceConnect, kind, got)
		}
		if g.Resource.Kind = KindService; act != ActServiceConnect && g.Admits(testRequester, 1, g.Resource, act, now) {
			t.Errorf("%s on a service: admitted", act)
		}
	}
}

// The lease of a whole connection, so that whoever reads it can tell the machine from its owner.
func TestMachineIsNotItsOwner(t *testing.T) {
	m := newMachineFixture(t)
	g, live := m.connected(t).Grant()
	if !live || g.Via != testMachineGrant || len(g.Scopes) != 1 || g.Scopes[0].Resource != m.grant.Resource ||
		!slices.Equal(g.Scopes[0].Actions, []Action{ActServiceConnect}) {
		t.Fatalf("a machine's lease %+v, live %t", g, live)
	}
	want := m.h.v.Owner()
	want.Machine = testRequester
	if g.Principal != want {
		t.Fatalf("a machine's principal %+v, want %+v", g.Principal, want)
	}
}

func TestMachineOwesAProofWithItsAnswer(t *testing.T) {
	other := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32))
	resign := func(bend func(*PeerProof)) func(*testing.T, *machineFixture, PeerProof) *PeerSignature {
		return func(t *testing.T, m *machineFixture, p PeerProof) *PeerSignature {
			bend(&p)
			return m.signed(t, p)
		}
	}
	altered := func(bend func(*PeerSignature)) func(*testing.T, *machineFixture, PeerProof) *PeerSignature {
		return func(t *testing.T, m *machineFixture, p PeerProof) *PeerSignature {
			s := m.signed(t, p)
			bend(s)
			return s
		}
	}
	for name, sent := range map[string]func(*testing.T, *machineFixture, PeerProof) *PeerSignature{
		"none":  func(*testing.T, *machineFixture, PeerProof) *PeerSignature { return nil },
		"empty": func(*testing.T, *machineFixture, PeerProof) *PeerSignature { return &PeerSignature{} },
		"by another key": func(t *testing.T, _ *machineFixture, p PeerProof) *PeerSignature {
			s := peerFixture{proof: p}.sign(t, other)
			return &s
		},
		"by another key, which it names as its own": func(t *testing.T, _ *machineFixture, p PeerProof) *PeerSignature {
			key, err := ParseMachineKey(KeyAlgEd25519, other.Public().(ed25519.PublicKey))
			if err != nil {
				t.Fatal(err)
			}
			p.RequesterKeyID = key.ID()
			s := peerFixture{proof: p}.sign(t, other)
			return &s
		},
		"for another connection":            resign(func(p *PeerProof) { p.CID = "cid2" }),
		"for another permit":                resign(func(p *PeerProof) { p.PermitHash[0] ^= 1 }),
		"for another certificate of its":    resign(func(p *PeerProof) { p.RequesterFingerprint[0] ^= 1 }),
		"for another certificate of ours":   resign(func(p *PeerProof) { p.HostFingerprint[0] ^= 1 }),
		"for another machine":               resign(func(p *PeerProof) { p.MachineID = "m_other" }),
		"for another key version of ours":   resign(func(p *PeerProof) { p.KeyVersion++ }),
		"for another control plane":         resign(func(p *PeerProof) { p.CPOrigin = "https://other.lem.example" }),
		"as another machine":                resign(func(p *PeerProof) { p.RequesterMachine = "m_other" }),
		"as another key version":            resign(func(p *PeerProof) { p.RequesterKeyVersion++ }),
		"under another grant":               resign(func(p *PeerProof) { p.Grant = "mgr_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ" }),
		"for another service":               resign(func(p *PeerProof) { p.Resource = "svc_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ" }),
		"for another action":                resign(func(p *PeerProof) { p.Action = ActTerminalAttach }),
		"labelled ed25519":                  altered(func(s *PeerSignature) { s.Alg = "ed25519" }),
		"labelled EdDSA":                    altered(func(s *PeerSignature) { s.Alg = "EdDSA" }),
		"labelled by what is not here yet":  altered(func(s *PeerSignature) { s.Alg = "ML-DSA-65" }),
		"with padding":                      altered(func(s *PeerSignature) { s.Key += "=" }),
		"with a key over the bound":         altered(func(s *PeerSignature) { s.Key = EncodeBase64URL(make([]byte, maxMachineKey+1)) }),
		"with a signature over the bound":   altered(func(s *PeerSignature) { s.Sig = EncodeBase64URL(make([]byte, maxMachineSig+1)) }),
		"with a key that signs for anybody": altered(func(s *PeerSignature) { s.Key = EncodeBase64URL(append([]byte{1}, make([]byte, 31)...)) }),
	} {
		m := newMachineFixture(t)
		l := m.pending(t)
		if err := l.AcceptAnswer(m.sdpB, sent(t, m, m.proof(l))); reasonOf(err) != string(ReasonLease) || !isClosed(l.Done()) {
			t.Errorf("a proof %s: %v, closed %t", name, err, isClosed(l.Done()))
		}
	}

	m := newMachineFixture(t)
	l := m.pending(t)
	if err := l.AcceptAnswer(answerSDP([32]byte{1}), m.signed(t, m.proof(l))); err == nil || !isClosed(l.Done()) {
		t.Errorf("a good proof with another certificate's answer: %v", err)
	}
	guest := m.claims()
	for name, c := range map[string]ConnectionClaims{"the owner's": m.base, "a guest's": guest} {
		l, err := m.verify(t, c)
		if err != nil {
			t.Fatal(err)
		}
		if err := l.AcceptAnswer(m.sdpB, m.signed(t, m.proof(l))); reasonOf(err) != string(ReasonLease) || !isClosed(l.Done()) {
			t.Errorf("%s browser's answer with a machine's proof: %v", name, err)
		}
	}
}

func TestMachineLeaseEndsWithItsGrant(t *testing.T) {
	for name, c := range map[string]struct {
		end func(*machineFixture)
		// How long after the machine is let in it is to be out.
		after time.Duration
	}{
		"it runs out":                 {func(m *machineFixture) {}, 100 * time.Second},
		"it is removed":               {func(m *machineFixture) { m.grants.remove() }, 0},
		"it ends sooner":              {func(m *machineFixture) { m.grant.NotAfter = m.now.Add(10 * time.Second); m.grants.put(m.grant) }, 10 * time.Second},
		"it is another key's":         {func(m *machineFixture) { m.grant.KeyVersion++; m.grants.put(m.grant) }, 0},
		"it is given another key":     {func(m *machineFixture) { m.grant.KeyID[0] ^= 1; m.grants.put(m.grant) }, 0},
		"it is another service's":     {func(m *machineFixture) { m.grant.Resource.ID = "svc_other"; m.grants.put(m.grant) }, 0},
		"the session has no machines": {func(m *machineFixture) { m.negotiated(false) }, 0},
	} {
		m := newMachineFixture(t)
		m.grant.NotAfter = m.now.Add(100 * time.Second)
		m.grants.put(m.grant)
		l, owner, guest := m.connected(t), m.connectAs(t, m.base), m.connectAs(t, m.claims())
		m.setShare(RoleTerminalViewer, time.Hour)
		if n := m.h.clock.due(); n != 0 {
			t.Errorf("%s: %d timers are due with nothing over", name, n)
		}
		c.end(m)
		m.h.v.PolicyChanged()
		if c.after > 0 {
			m.h.clock.Advance(c.after - time.Second)
			if _, live := l.Grant(); !live {
				t.Errorf("%s: the lease ended a second early", name)
			}
			m.h.clock.Advance(time.Second)
		}
		if !isClosed(l.Done()) {
			t.Errorf("%s: a machine's lease outlived its grant", name)
		}
		if isClosed(owner.Done()) || isClosed(guest.Done()) {
			t.Errorf("%s: a person's lease ended with a machine's grant", name)
		}
	}

	m := newMachineFixture(t)
	l := m.connected(t)
	m.h.clock.Advance(LeaseDuration - time.Second)
	if _, live := l.Grant(); !live {
		t.Fatalf("a machine's lease ended before %v", LeaseDuration)
	}
	m.h.clock.Advance(time.Second)
	if !isClosed(l.Done()) {
		t.Fatalf("a machine's lease with no extension outlived %v", LeaseDuration)
	}
	m = newMachineFixture(t)
	l = m.connected(t)
	m.grants.remove()
	if _, live := l.Grant(); live {
		t.Fatal("a lease grants after its grant was removed, before anyone was told")
	}
}

func TestMachineGrantIsReadAgain(t *testing.T) {
	m := newMachineFixture(t)
	m.grants.afterRead = func() { delete(m.grants.m, testMachineGrant) }
	if _, err := m.verify(t, m.machineClaims()); reasonOf(err) != string(ReasonPrincipal) {
		t.Errorf("a grant that ended during verification: %v", err)
	}

	m = newMachineFixture(t)
	l := m.pending(t)
	m.grants.remove()
	if err := l.AcceptAnswer(m.sdpB, m.signed(t, m.proof(l))); reasonOf(err) != string(ReasonLease) || !isClosed(l.Done()) {
		t.Errorf("a grant that ended between permit and answer: %v", err)
	}

	m = newMachineFixture(t)
	l = m.pending(t)
	proof := m.signed(t, m.proof(l))
	m.grants.afterRead = func() {
		m.grant.NotAfter = m.now
		m.grants.m[testMachineGrant] = m.grant
	}
	if err := l.AcceptAnswer(m.sdpB, proof); reasonOf(err) != string(ReasonLease) || !isClosed(l.Done()) {
		t.Errorf("a grant that ended while the answer was looked at: %v", err)
	}

	next := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32))
	key, err := ParseMachineKey(KeyAlgEd25519, next.Public().(ed25519.PublicKey))
	if err != nil {
		t.Fatal(err)
	}
	for name, taken := range map[string]bool{"the key it had": false, "the key it has": true} {
		m = newMachineFixture(t)
		l = m.pending(t)
		p, by := m.proof(l), m.peer.priv
		m.grant.KeyID = key.ID()
		m.grants.put(m.grant)
		if taken {
			p.RequesterKeyID, by = key.ID(), next
		}
		s := peerFixture{proof: p}.sign(t, by)
		if err := l.AcceptAnswer(m.sdpB, &s); (err == nil) != taken {
			t.Errorf("a grant given another key between permit and answer, a proof by %s: %v", name, err)
		}
	}
}

// A restart keeps both certificates, so it owes no new proof.
func TestMachineRestartKeepsItsCertificate(t *testing.T) {
	m := newMachineFixture(t)
	restarts := func() *ConnectionLease {
		l := m.connected(t)
		if err := l.BeginRestart(); err != nil {
			t.Fatal(err)
		}
		return l
	}
	l := restarts()
	if err := l.AcceptRestartAnswer(m.sdpB); err != nil {
		t.Fatal(err)
	}
	if err := l.CheckRestartCertificate([]byte("another certificate")); err == nil || !isClosed(l.Done()) {
		t.Errorf("restarted onto another certificate: %v", err)
	}
	l = restarts()
	if err := l.AcceptRestartAnswer(answerSDP([32]byte{1})); err == nil || !isClosed(l.Done()) {
		t.Errorf("a restart answered under another certificate: %v", err)
	}
}

func TestServiceAndLinkOperations(t *testing.T) {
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
		{ActServiceCreate, ActMachineOperate, ActMachineOperateRecent, here, service},
		{ActServiceDelete, ActMachineOperate, ActMachineOperateRecent, service, here},
		{ActServiceRename, ActMachineOperate, ActMachineOperateRecent, service, here},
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
