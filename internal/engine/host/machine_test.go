// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"crypto/ed25519"
	"crypto/sha256"
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	svcA        = "svc_01J0000000000000000000000E"
	deviceID    = "m_requester"
	linkID      = "mgr_01J0000000000000000000000F"
	otherLinkID = "mgr_01J0000000000000000000000G"
)

func (r *fakeResources) MachineGrant(id string) (protocol.MachineGrant, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	g, ok := r.links[id]
	return g, ok
}

func (r *fakeResources) link(g protocol.MachineGrant) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.links == nil {
		r.links = map[string]protocol.MachineGrant{}
	}
	r.links[g.ID] = g
	r.exists[g.Resource] = true
}

func (r *fakeResources) unlink(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.links, id)
}

// Another machine of the owner's.
type device struct {
	t    *testing.T
	priv ed25519.PrivateKey
	key  protocol.KeyID
}

func newDevice(t *testing.T) device {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	key, err := protocol.ParseMachineKey(protocol.KeyAlgEd25519, pub)
	if err != nil {
		t.Fatal(err)
	}
	return device{t: t, priv: priv, key: key.ID()}
}

func (d device) grant(id string, until time.Time) protocol.MachineGrant {
	return protocol.MachineGrant{ID: id, Machine: deviceID, KeyVersion: 1, KeyAlg: protocol.KeyAlgEd25519, KeyID: d.key,
		Resource: protocol.Ref{Kind: protocol.KindService, ID: svcA}, NotAfter: until}
}

// A whole and valid request, whose answer goes over the control channel and so has no proof.
func (d device) unproven(link string) browserOpts {
	return browserOpts{res: svcA, permitMut: func(c *protocol.ConnectionClaims) {
		c.Version, c.SessionID, c.Action = protocol.PermitVersionMachine, "", protocol.ActServiceConnect
		c.Grant, c.RequesterMachine, c.RequesterKeyVersion = link, deviceID, 1
	}}
}

func (d device) asks(link string) browserOpts {
	o := d.unproven(link)
	o.peer = func(b *browser, offer string) *protocol.PeerSignature {
		fp, err := protocol.ParseSDPFingerprint(offer)
		if err != nil {
			d.t.Error(err)
			return nil
		}
		msg, err := protocol.PeerProof{CPOrigin: b.h.cp.origin, CID: b.cid, MachineID: testMachine, KeyVersion: 1,
			RequesterMachine: deviceID, RequesterKeyVersion: 1, RequesterKeyAlg: protocol.KeyAlgEd25519, RequesterKeyID: d.key,
			PermitHash: sha256.Sum256([]byte(b.permit)), Grant: link, Resource: svcA, Action: protocol.ActServiceConnect,
			HostFingerprint: fp, RequesterFingerprint: b.fp}.Encode()
		if err != nil {
			d.t.Error(err)
			return nil
		}
		return &protocol.PeerSignature{Alg: protocol.KeyAlgEd25519, Key: protocol.EncodeBase64URL(d.priv.Public().(ed25519.PublicKey)),
			Sig: protocol.EncodeBase64URL(ed25519.Sign(d.priv, msg))}
	}
	return o
}

// As if the control session had negotiated the version for machines, which no session does.
func (h *harness) machinesOn() {
	h.t.Helper()
	h.engine.mu.Lock()
	s := h.engine.ctrl.session
	h.engine.mu.Unlock()
	s.Machines = true
	h.engine.verifier.SetSession(s)
}

func (h *harness) connects(o browserOpts) *browser {
	h.t.Helper()
	b := h.newBrowser(o)
	h.expectEstablished(b.cid)
	b.waitOpen()
	return b
}

func machineHarness(t *testing.T, o harnessOpts) (*harness, device) {
	t.Helper()
	o.cp = sharingCP
	h := newHarness(t, o)
	d := newDevice(t)
	h.barrier()
	h.res.link(d.grant(linkID, h.cp.cpNow().Add(time.Hour)))
	return h, d
}

func TestNoMachineComesInAtAVersionOffered(t *testing.T) {
	parallel(t)
	if v := slices.Max(supportedProto); v >= wire.VersionMachines {
		t.Fatalf("version %d is offered, and machines come in from %d", v, wire.VersionMachines)
	}
	if grantsOf(FromManager(nil)) != nil {
		t.Error("the engine's own resources hold machine grants")
	}
	h, d := machineHarness(t, harnessOpts{})
	b := h.newBrowser(d.asks(linkID))
	if e := h.expectConnError(b.cid); e.Reason != string(protocol.ReasonPrincipal) {
		t.Errorf("a machine with a grant at version %d: %+v", engineVersion, e)
	}
	if n := h.pcs.Load(); n != 0 {
		t.Errorf("%d peer connections made for it", n)
	}
}

// What the control plane sends brings no proof, so a machine with all else gets no further than its
// answer.
func TestAMachinesAnswerFromTheControlPlaneIsRefused(t *testing.T) {
	parallel(t)
	h, d := machineHarness(t, harnessOpts{})
	h.machinesOn()
	b := h.newBrowser(d.unproven(linkID))
	if e := h.expectConnError(b.cid); e.Reason != string(protocol.ReasonLease) {
		t.Errorf("%+v", e)
	}
	if got := h.sent(b.cid); !slices.Contains(got, "offer") || h.srds.Load() != 0 {
		t.Errorf("sent %q, and %d remote descriptions were set", got, h.srds.Load())
	}
}

func TestAProofIsForAMachinesFirstAnswerAlone(t *testing.T) {
	parallel(t)
	h, d := machineHarness(t, harnessOpts{})
	h.machinesOn()
	browsers := browserOpts{res: trmA, peer: d.asks(linkID).peer}
	if e := h.expectConnError(h.newBrowser(browsers).cid); e.Reason != string(protocol.ReasonLease) || h.srds.Load() != 0 {
		t.Errorf("a browser's answer with a proof: %+v, %d remote descriptions", e, h.srds.Load())
	}
	b := h.connects(d.asks(linkID))
	h.session().send(&wire.ConnectionRestart{Envelope: env(), CID: b.cid, ICEServers: []wire.ICEServer{}})
	if m := h.expectClosed(b.cid); m.Reason != "lease" {
		t.Errorf("a restart's answer with a proof: %+v", m)
	}
}

func TestAMachineIsGivenNoStream(t *testing.T) {
	parallel(t)
	h, d := machineHarness(t, harnessOpts{})
	h.machinesOn()
	b := h.connects(d.asks(linkID))
	hc := h.engine.conn(b.cid)
	streams := everyStream()
	for name, syn := range maps.Clone(streams) {
		for _, id := range []string{trmA, trmB, appA, testMachine} {
			if strings.Contains(syn, id) {
				streams[name+", on the service"] = strings.ReplaceAll(syn, id, svcA)
			}
		}
	}
	for _, typ := range []string{"tcp", "service"} {
		streams[typ] = fmt.Sprintf(`{"type":%q,"resource":%q}`, typ, svcA)
	}
	if got := hc.given(t, streams); len(got) != 0 {
		t.Errorf("a machine is given %q", got)
	}
	if hc.byOwner() {
		t.Error("a machine's connection passes for its owner's")
	}
	b.handshake()
	if _, reset := b.open(1, terminalSYN(trmA)); reset == nil || reset.Code != refuseNotFound.Code || reset.Message != refuseNotFound.Message {
		t.Errorf("a machine's terminal: %+v", reset)
	}
	if n := h.res.openCount(); n != 0 {
		t.Errorf("the resource side was asked %d times", n)
	}
}

func TestWhoMayAskForAStream(t *testing.T) {
	owner := protocol.Principal{Issuer: "https://app.lem.example", Subject: "u_owner", Tenant: "t"}
	with := func(bend func(*protocol.Principal)) protocol.Principal { p := owner; bend(&p); return p }
	for name, c := range map[string]struct {
		p   protocol.Principal
		via string
		may bool
	}{
		"the owner":                   {owner, "", true},
		"a guest under a share":       {with(func(p *protocol.Principal) { p.Subject = "u_guest" }), shareID, true},
		"a stranger":                  {with(func(p *protocol.Principal) { p.Subject = "u_guest" }), "", false},
		"a guest of another account":  {with(func(p *protocol.Principal) { p.Tenant = "t2" }), shareID, false},
		"a guest of another host":     {with(func(p *protocol.Principal) { p.Issuer = "https://other.example" }), shareID, false},
		"a machine under its grant":   {with(func(p *protocol.Principal) { p.Machine = deviceID }), linkID, false},
		"a machine under a share":     {with(func(p *protocol.Principal) { p.Machine = deviceID }), shareID, false},
		"a machine that has no grant": {with(func(p *protocol.Principal) { p.Machine = deviceID }), "", false},
	} {
		if got := mayAsk(protocol.Grant{Principal: c.p, Via: c.via}, owner); got != c.may {
			t.Errorf("%s: %t, want %t", name, got, c.may)
		}
	}
}

// Machines have used up what is theirs, and it is nobody else's.
func TestMachinesSpendTheirOwnBudget(t *testing.T) {
	parallel(t)
	h, d := machineHarness(t, harnessOpts{hooks: hooks{guestBudget: func(kind string) *session.Budget {
		if kind == "machines" {
			return session.NewBudget(0, session.MachineMaxQueuedBytes)
		}
		return nil
	}}})
	h.machinesOn()
	h.share(protocol.RoleTerminalViewer, time.Hour)
	b := h.connects(d.asks(linkID))
	b.handshake()
	if _, reset := b.open(1, terminalSYN(trmA)); reset == nil || reset.Code != session.BusyCode {
		t.Errorf("a machine past the machines' budget: %+v", reset)
	}
	if _, reset := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)}).open(1, viewSYN(trmA)); reset != nil {
		t.Errorf("a guest beside it: %+v", reset)
	}
	if status, _, _ := h.establish(browserOpts{res: appA}).get(1, "/hello"); status != 200 {
		t.Errorf("the owner beside it: %d", status)
	}
}

func TestMachineConnectionsAreBounded(t *testing.T) {
	parallel(t)
	h, d := machineHarness(t, harnessOpts{})
	h.machinesOn()
	waiting := func(o browserOpts) *browser {
		o.noAnswer = true
		return h.newBrowser(o)
	}
	offered := func(b *browser) *browser {
		t.Helper()
		waitFor(t, func() bool { return slices.Contains(h.sent(b.cid), "offer") }, "the offer")
		return b
	}
	refused := func(what string, b *browser) {
		t.Helper()
		if e := h.expectConnError(b.cid); e.Reason != string(protocol.ReasonLease) {
			t.Errorf("%s: %+v", what, e)
		}
	}
	link := func(i int) string {
		id := fmt.Sprintf("mgr_01J00000000000000000000%03d", i)
		h.res.link(d.grant(id, h.cp.cpNow().Add(time.Hour)))
		return id
	}
	var first *browser
	for i := range maxMachineConns / maxConnsOfGrant {
		id := link(i)
		for range maxConnsOfGrant {
			b := offered(waiting(d.unproven(id)))
			if first == nil {
				first = b
			}
		}
		if i == 0 {
			refused("one too many under a grant", waiting(d.unproven(id)))
		}
	}
	last := link(maxMachineConns)
	refused("one machine's too many", waiting(d.unproven(last)))
	offered(waiting(browserOpts{res: trmA}))
	offered(waiting(browserOpts{res: appA}))
	h.engine.conn(first.cid).close(closePeer)
	offered(waiting(d.unproven(last)))
	if maxMachineConns != 16 || maxConnsOfGrant != 2 {
		t.Errorf("%d machines' connections and %d under one grant, want 16 and 2", maxMachineConns, maxConnsOfGrant)
	}
}

// With Lock on a machine shows no pass, and its grant is not among what the owner has proven.
func TestALockedMachineLetsNoMachineIn(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{cp: sharingCP})
	r.barrier()
	d := newDevice(t)
	r.res.link(d.grant(linkID, r.cp.cpNow().Add(time.Hour)))
	r.machinesOn()
	r.connects(d.asks(linkID))
	r.turnOn()
	srds := r.srds.Load()
	b := r.newBrowser(d.asks(linkID))
	if e := r.expectConnError(b.cid); e.Reason != string(protocol.ReasonPrincipal) || r.srds.Load() != srds {
		t.Errorf("%+v, %d remote descriptions more", e, r.srds.Load()-srds)
	}
}
