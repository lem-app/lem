// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Refused before the answer is applied: nothing of the peer the control plane named is taken.
func (h *harness) refusedForDevice(b *browser) {
	h.t.Helper()
	if e := h.expectConnError(b.cid); e.Reason != string(protocol.ReasonDevice) {
		h.t.Fatalf("connection.error %+v", e)
	}
	if slices.Contains(h.sent(b.cid), "established") {
		h.t.Fatal("established")
	}
	if h.res.openCount() != 0 {
		h.t.Fatal("a stream was admitted")
	}
}

// The control plane signs permits and carries the signaling: on its own it can mint a valid
// permit for its own certificate and answer the machine's offer. That opens nothing.
func TestPermitAloneOpensNothing(t *testing.T) {
	parallel(t)
	for _, res := range []string{trmA, appA} {
		h := newHarness(t, harnessOpts{})
		b := h.newBrowser(browserOpts{res: res, noProof: true})
		h.refusedForDevice(b)
		if h.srds.Load() != 0 {
			t.Fatalf("%s: the answer of a peer nobody approved was applied", res)
		}
	}
}

// A proof is for one connection: this permit, these two certificates, this resource and action,
// this machine and key, and the roster the machine holds. Signed over anything else, or by a
// browser the machine does not know, it is not one.
func TestDeviceProofForAnotherConnectionRefused(t *testing.T) {
	parallel(t)
	other := protocol.Fingerprint{1, 2, 3}
	stranger := devicetest.New()
	one := uint32(1)
	cases := map[string]browserOpts{
		"another connection":                           {proofMut: func(p *protocol.DeviceProof) { p.CID = "AAAAAAAAAAAAAAAAAAAAAA" }},
		"another permit":                               {proofMut: func(p *protocol.DeviceProof) { p.PermitHash[0] ^= 1 }},
		"another host certificate":                     {proofMut: func(p *protocol.DeviceProof) { p.HostFingerprint = other }},
		"another browser certificate":                  {proofMut: func(p *protocol.DeviceProof) { p.BrowserFingerprint = other }},
		"another resource":                             {proofMut: func(p *protocol.DeviceProof) { p.Resource = trmB }},
		"another action":                               {proofMut: func(p *protocol.DeviceProof) { p.Action = protocol.ActAppOpen }},
		"another machine":                              {proofMut: func(p *protocol.DeviceProof) { p.MachineID = "m_01J0000000000000000000000Z" }},
		"another key version":                          {proofMut: func(p *protocol.DeviceProof) { p.KeyVersion = 2 }},
		"another control plane":                        {proofMut: func(p *protocol.DeviceProof) { p.CPOrigin = "https://lem.example" }},
		"another roster head":                          {proofMut: func(p *protocol.DeviceProof) { p.RosterHead[0] ^= 1 }},
		"a later roster":                               {proofMut: func(p *protocol.DeviceProof) { p.RosterSeq = 1 }},
		"a browser the machine does not know":          {device: stranger},
		"a stranger naming the approved browser's key": {device: stranger},
		"the head rewritten in signaling":              {evidenceMut: func(m *wire.ConnectionAnswer) { m.RS = &one }},
		"no signature":                                 {evidenceMut: func(m *wire.ConnectionAnswer) { m.DP = "" }},
		"no key":                                       {evidenceMut: func(m *wire.ConnectionAnswer) { m.DK = "" }},
		"no head":                                      {evidenceMut: func(m *wire.ConnectionAnswer) { m.RS, m.RH = nil, "" }},
	}
	for name, o := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{})
			if name == "a stranger naming the approved browser's key" {
				dk := protocol.EncodeBase64URL(h.dev.ID[:])
				o.evidenceMut = func(m *wire.ConnectionAnswer) { m.DK = dk }
			}
			o.res = trmA
			h.refusedForDevice(h.newBrowser(o))
			if h.srds.Load() != 0 {
				t.Fatal("the answer was applied")
			}
			// The machine still admits the approved browser.
			h.establish(browserOpts{res: trmA})
		})
	}
}

// What the approved browser signed for one connection, taken from signaling and sent as the
// proof of another: a second connection to the same terminal, with a permit of its own.
func TestDeviceProofReplayedOnAnotherConnection(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	var mu sync.Mutex
	var seen *wire.ConnectionAnswer
	h.establish(browserOpts{res: trmA, evidenceMut: func(m *wire.ConnectionAnswer) {
		mu.Lock()
		c := *m
		seen = &c
		mu.Unlock()
	}})
	b := h.newBrowser(browserOpts{res: trmA, evidenceMut: func(m *wire.ConnectionAnswer) {
		mu.Lock()
		m.DK, m.DP, m.RS, m.RH = seen.DK, seen.DP, seen.RS, seen.RH
		mu.Unlock()
	}})
	h.refusedForDevice(b)
}

// The control plane puts its own certificate in the permit and in the answer, to be the peer
// itself. The browser signed for the certificate it holds, so the machine refuses.
func TestSubstitutedBrowserFingerprintRefused(t *testing.T) {
	parallel(t)
	_, der, _ := newCertificateDER()
	cnf := protocol.CertificateFingerprint(der)
	h := newHarness(t, harnessOpts{hooks: hooks{disablePionFingerprintCheck: true}})
	b := h.newBrowser(browserOpts{res: trmA, permitFP: &cnf, signOwnFP: true,
		mangleAnswer: func(sdp string) string { return replaceFingerprint(sdp, cnf) }})
	h.refusedForDevice(b)
	if h.srds.Load() != 0 {
		t.Fatal("the answer was applied")
	}
}

// Nobody ran lem approve: the machine admits nobody, whatever the control plane signs, and its
// log says what to do. An approval counts from the next connection, with no restart.
func TestNoRosterAdmitsNobody(t *testing.T) {
	parallel(t)
	var logs syncBuffer
	h := newHarness(t, harnessOpts{noRoster: true, logTo: &logs})
	for _, o := range []browserOpts{{res: trmA}, {res: appA}, {res: trmA, noProof: true}} {
		b := h.newBrowser(o)
		h.refusedForDevice(b)
		if slices.Contains(h.sent(b.cid), "offer") {
			t.Fatal("an offer went out from a machine nobody approved")
		}
	}
	if !strings.Contains(logs.String(), "lem approve") {
		t.Fatalf("the log does not say to run lem approve:\n%s", logs.String())
	}
	h.approve(h.dev)
	h.establish(browserOpts{res: trmA})
}

// lem approve --replace: the browsers the machine knew are out, their connections with them.
func TestRosterReplacedEndsItsConnections(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	old := h.establish(browserOpts{res: trmA})
	next := devicetest.New()
	h.approve(next)
	if got := h.waitClosed(old.cid); !strings.HasPrefix(got, "closed:") {
		t.Fatalf("the replaced browser's connection: %s", got)
	}
	h.refusedForDevice(h.newBrowser(browserOpts{res: trmA}))
	h.establish(browserOpts{res: trmA, device: next})
}

// A roster file that is damaged, or was pinned for another enrollment, is no roster.
func TestUnusableRosterAdmitsNobody(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	h.establish(browserOpts{res: trmA})
	if err := h.dir.SaveTrust(devstate.NewTrust("m_01J0000000000000000000000Z", h.dev.Chain, nil)); err != nil {
		t.Fatal(err)
	}
	h.refusedForDevice(h.newBrowser(browserOpts{res: trmA}))
	if err := h.dir.WriteFile(devstate.TrustFile, []byte(`{"schema":1}`)); err != nil {
		t.Fatal(err)
	}
	// The trust file is read again when its time, size or inode moves: a write within the clock's
	// step of the last could look like no change, so its time is moved on outright.
	later := time.Now().Add(time.Hour)
	if err := os.Chtimes(filepath.Join(h.dir.Path(), devstate.TrustFile), later, later); err != nil {
		t.Fatal(err)
	}
	h.refusedForDevice(h.newBrowser(browserOpts{res: trmA}))
}

// As shipped, with a control plane that offers every version and a share the resource side
// holds: no guest permit is admitted and share.grant is refused. The owner is untouched.
func TestGuestsAndShareGrantRefused(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{noGuests: true})
	if h.engine.verifier.Sharing() || h.engine.AppSharing() {
		t.Fatal("the session admits guests")
	}
	h.share(protocol.RoleTerminalViewer, time.Hour)
	g := h.newBrowser(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	h.expectConnError(g.cid)
	if s := h.sent(g.cid); slices.Contains(s, "offer") || slices.Contains(s, "established") {
		t.Fatalf("a guest got %v", s)
	}
	h.shareApp(time.Hour)
	ga := h.newBrowser(browserOpts{res: appA, permitMut: guestPermit(protocol.ActAppOpen)})
	h.expectConnError(ga.cid)
	if s := h.sent(ga.cid); slices.Contains(s, "offer") || slices.Contains(s, "established") {
		t.Fatalf("an app guest got %v", s)
	}
	args := fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":%q},"role":%q,"not_after":%d}`,
		shareID, guestSub, protocol.RoleTerminalViewer, h.cp.cpNow().Add(time.Hour).UnixMilli())
	if r := h.operate(protocol.ActShareGrant, protocol.Ref{Kind: protocol.KindTerminal, ID: trmA}, args, nil); r.State == "succeeded" {
		t.Fatalf("share.grant: %+v", r)
	}
	owner := h.establish(browserOpts{res: trmA})
	if _, reset := owner.open(1, viewSYN(trmA)); reset == nil {
		t.Fatal("a view stream on a machine that admits no guest")
	}
}

// A restart's answer is the same peer saying so again: without the approved browser's
// signature over it the connection ends, and with it the session goes on.
func TestRestartAnswerNeedsTheProof(t *testing.T) {
	parallel(t)
	stranger := devicetest.New()
	cases := map[string]func(h *harness, m *wire.ConnectionAnswer){
		"no proof": func(_ *harness, m *wire.ConnectionAnswer) { m.DK, m.DP, m.RS, m.RH = "", "", nil, "" },
		"another browser's key": func(_ *harness, m *wire.ConnectionAnswer) {
			m.DK = protocol.EncodeBase64URL(stranger.ID[:])
		},
		// The roster's other browser, with a proof that is right in every way but whose it is:
		// a connection stays the browser's that opened it.
		"a proof by the roster's other browser": func(h *harness, m *wire.ConnectionAnswer) {
			b := h.browserOf(m.CID)
			*m = *b.provenBy(h.second, b.lastOffer(), m.SDP)
		},
	}
	for name, mut := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{cp: restartCP, twoBrowsers: true})
			var mu sync.Mutex
			n := 0
			b := h.establish(browserOpts{res: trmA, evidenceMut: func(m *wire.ConnectionAnswer) {
				mu.Lock()
				n++
				second := n > 1
				mu.Unlock()
				if second {
					mut(h, m)
				}
			}})
			h.askRestart(b, nil)
			if got := h.waitClosed(b.cid); !strings.HasPrefix(got, "closed:") {
				t.Fatalf("after a restart answer nobody approved: %s", got)
			}
			if h.established(b.cid) != 1 {
				t.Fatal("established again")
			}
		})
	}
}

// A browser the first one added, with no step at this machine: its first answer brings the entry
// that added it. The machine takes the entry because a browser it approved signed it, keeps the
// longer roster on disk, and admits the new browser.
func TestSecondBrowserIsAdmittedByItsEntry(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	second := devicetest.NewKey()
	h.dev.Add(second)

	b := h.establish(browserOpts{res: trmA, device: second})
	if n := len(b.shown()); n != 1 {
		t.Fatalf("the first offer showed %d roster entries, want the 1 the machine held", n)
	}
	tr, err := h.dir.LoadTrust()
	if err != nil {
		t.Fatal(err)
	}
	if head, _ := tr.Head(); head.Seq != 1 || len(head.Members) != 2 || head.Hash != second.Head.Hash {
		t.Fatalf("the roster on disk: %+v", head)
	}
	// The next offer shows the longer roster.
	b2 := h.establish(browserOpts{res: trmA, device: second})
	if n := len(b2.shown()); n != 2 {
		t.Fatalf("the next offer showed %d roster entries, want 2", n)
	}
	// The first browser, which signs under the head it had before: still on the roster, and
	// that head is one the roster went through.
	old, err := protocol.VerifyRoster(h.dev.Chain[:1])
	if err != nil {
		t.Fatal(err)
	}
	h.establish(browserOpts{res: trmA, head: &old})
}

// The roster an offer shows travels beside the signature, so the head it ends at is signed into
// hp: a relay that swaps the chain for another makes the browser's check of hp fail.
func TestOfferSignsTheRosterItShows(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	second := devicetest.NewKey()
	h.dev.Add(second)
	h.establish(browserOpts{res: trmA, device: second})
	b := h.establish(browserOpts{res: trmA, device: second})
	b.mu.Lock()
	rc, rs, rh, hp := b.offerRC, b.offerRS, b.offerRH, b.offerHP
	b.mu.Unlock()
	if len(rc) != 2 || rs == nil {
		t.Fatalf("the offer showed %d entries, rs %v", len(rc), rs)
	}
	last, err := protocol.ParseRosterEntry([]byte(rc[len(rc)-1]))
	if err != nil {
		t.Fatal(err)
	}
	hash, err := last.Hash()
	if err != nil {
		t.Fatal(err)
	}
	if *rs != last.Seq || rh != protocol.EncodeBase64URL(hash[:]) {
		t.Fatalf("rs %d rh %s: the chain shown ends at %d %x", *rs, rh, last.Seq, hash)
	}
	// What the browser checks hp against, with the head of another chain: refused.
	pub := h.key.Public()
	other := *rs - 1
	if _, err := protocol.VerifyOffer(protocol.OfferCheck{
		CPOrigin: h.cp.origin, CID: b.cid, MachineID: testMachine, KeyVersion: 1,
		Permit: b.permit, HostKey: protocol.EncodeBase64URL(pub[:]), Proof: hp, OfferSDP: b.lastOffer(),
		RosterSeq: &other, RosterHash: rh,
	}); err == nil {
		t.Fatal("hp verified for a roster head the machine did not send")
	}
}

func TestRosterEntriesNobodyApprovedSigned(t *testing.T) {
	parallel(t)
	cases := map[string]func(h *harness) browserOpts{
		// What a control plane can do: make a key, write an entry adding it, sign with it.
		"a stranger adds itself": func(h *harness) browserOpts {
			stranger := devicetest.NewKey()
			genesis, _ := protocol.VerifyRoster(h.dev.Chain)
			e, err := protocol.NewRosterAdd(nil, stranger.Key, genesis, stranger.Member(), [32]byte{})
			if err != nil {
				h.t.Fatal(err)
			}
			stranger.Chain = append(append([]protocol.RosterEntry(nil), h.dev.Chain...), e)
			hash, _ := e.Hash()
			stranger.Head = protocol.RosterHead{Root: genesis.Root, Seq: 1, Hash: hash}
			return browserOpts{device: stranger}
		},
		// The same, naming the approved browser as the one that added it: the name is free to
		// write, the signature under it is not.
		"a stranger adds itself in a member's name": func(h *harness) browserOpts {
			stranger := devicetest.NewKey()
			genesis, _ := protocol.VerifyRoster(h.dev.Chain)
			e := protocol.RosterEntry{Root: genesis.Root, Seq: 1, Prev: genesis.Hash, Op: protocol.RosterAdd,
				Devices: []protocol.RosterDevice{{Sig: [protocol.P256PublicKeyLen]byte(stranger.Pub)}}, By: h.dev.ID}
			m, err := e.Message()
			if err != nil {
				h.t.Fatal(err)
			}
			sig, err := protocol.SignP256(rand.Reader, stranger.Key, m)
			if err != nil {
				h.t.Fatal(err)
			}
			e.Sig = [protocol.P256SignatureLen]byte(sig)
			stranger.Chain = append(append([]protocol.RosterEntry(nil), h.dev.Chain...), e)
			hash, _ := e.Hash()
			stranger.Head = protocol.RosterHead{Root: genesis.Root, Seq: 1, Hash: hash}
			return browserOpts{device: stranger}
		},
		"an added browser without its entry": func(h *harness) browserOpts {
			second := devicetest.NewKey()
			h.dev.Add(second)
			return browserOpts{device: second, noEntries: true}
		},
		"an entry of another roster": func(h *harness) browserOpts {
			a, b := devicetest.New(), devicetest.NewKey()
			a.Add(b)
			b.Chain = append(append([]protocol.RosterEntry(nil), h.dev.Chain...), b.Chain[1])
			return browserOpts{device: b}
		},
	}
	for name, mk := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{})
			o := mk(h)
			o.res = trmA
			b := h.newBrowser(o)
			h.refusedForDevice(b)
			tr, err := h.dir.LoadTrust()
			if err != nil {
				t.Fatal(err)
			}
			if head, _ := tr.Head(); head.Seq != 0 || len(head.Members) != 1 {
				t.Fatalf("the roster on disk moved: %+v", head)
			}
		})
	}
}

// The longer roster is written before anybody is admitted on it. A machine that cannot write it
// admits nobody on it: after a restart it would hold the shorter one.
func TestLongerRosterIsKeptBeforeItAdmits(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	second := devicetest.NewKey()
	h.dev.Add(second)
	if err := os.Chmod(h.dir.Path(), 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(h.dir.Path(), 0o700) })
	b := h.newBrowser(browserOpts{res: trmA, device: second})
	h.refusedForDevice(b)
	if head, ok := h.engine.roster.RosterHead(); !ok || head.Seq != 0 {
		t.Fatalf("the machine holds %+v", head)
	}
}

// Two rosters with one beginning. The machine keeps the one it was shown first; a browser it
// approved that signs under the other is refused, and the terminal gets to know.
func TestRosterForkIsRefusedAndRecorded(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	genesis := h.dev.Chain
	second := devicetest.NewKey()
	h.dev.Add(second)
	h.establish(browserOpts{res: trmA, device: second})

	branch := &devicetest.Device{Key: h.dev.Key, Pub: h.dev.Pub, ID: h.dev.ID, Genesis: h.dev.Genesis, Chain: genesis}
	branch.Head, _ = protocol.VerifyRoster(genesis)
	third := devicetest.NewKey()
	branch.Add(third)

	// The other branch's browser: nobody here.
	b := h.newBrowser(browserOpts{res: trmA, device: third, noEntries: true})
	h.refusedForDevice(b)
	if tr, _ := h.dir.LoadTrust(); len(tr.Forks) != 0 {
		t.Fatalf("a browser this machine does not know recorded a fork: %+v", tr.Forks)
	}
	// A relay rewriting the head an approved browser's answer names: no signature under it.
	b = h.newBrowser(browserOpts{res: trmA, evidenceMut: func(m *wire.ConnectionAnswer) {
		m.RH = protocol.EncodeBase64URL(branch.Head.Hash[:])
	}})
	h.refusedForDevice(b)
	// wait-ok: what is asserted is that nothing is written, which has no event to wait for.
	time.Sleep(100 * time.Millisecond)
	if tr, _ := h.dir.LoadTrust(); len(tr.Forks) != 0 {
		t.Fatalf("a relay's claim recorded a fork: %+v", tr.Forks)
	}
	// The approved browser itself, signing under the other branch.
	b = h.newBrowser(browserOpts{res: trmA, device: branch, noEntries: true})
	h.refusedForDevice(b)
	deadline := time.Now().Add(5 * time.Second)
	for {
		tr, err := h.dir.LoadTrust()
		if err == nil && len(tr.Forks) == 1 && tr.Forks[0].Seq == 1 && tr.Forks[0].By == protocol.EncodeBase64URL(h.dev.ID[:]) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the fork was not recorded: %+v %v", tr, err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if head, _ := h.engine.roster.RosterHead(); head.Hash != second.Head.Hash {
		t.Fatal("the machine's roster moved")
	}
	// The browsers of the roster it holds go on.
	h.establish(browserOpts{res: trmA, device: second})
}

// A resource's own tab runs at another origin and cannot reach the browser's key. The browser
// signed the tab's key for that one resource on this machine, and the tab's own signature then
// opens it: end to end, through the answer as the control plane relays it.
func TestOwnTabOpensWithItsBrowsersDelegation(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	h.establish(browserOpts{res: trmA, tab: devicetest.NewKey()})
}

func TestOwnTabDelegationIsForOneResource(t *testing.T) {
	parallel(t)
	stranger := devicetest.New()
	cases := map[string]browserOpts{
		"signed for another terminal": {delegMut: func(m *protocol.DelegationMessage) { m.Resource = trmB }},
		"signed for another machine":  {delegMut: func(m *protocol.DelegationMessage) { m.MachineID = "m_01J0000000000000000000000Z" }},
		"signed for another origin than it names": {evidenceMut: func(m *wire.ConnectionAnswer) {
			raw, _ := protocol.DecodeBase64URL(m.DG)
			raw[len(raw)-10] ^= 1
			m.DG = protocol.EncodeBase64URL(raw)
		}},
		// What a control plane holds: a permit, and keys of its own.
		"no delegation, a key of the control plane's":    {evidenceMut: func(m *wire.ConnectionAnswer) { m.DG = "" }},
		"a delegation that does not parse":               {evidenceMut: func(m *wire.ConnectionAnswer) { m.DG = m.DG[:len(m.DG)-4] }},
		"signed by a browser this machine does not know": {device: stranger},
	}
	for name, o := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{})
			o.res, o.tab = trmA, devicetest.NewKey()
			h.refusedForDevice(h.newBrowser(o))
		})
	}
}

// A browser removed from the account is refused at the next connection request that carries the
// roster stored with the control plane, before its proof is looked at; a request carrying an
// older roster, or none, takes nothing back.
func TestRemovedBrowserRefusedOnTheStoredRoster(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	second := devicetest.NewKey()
	h.dev.Add(second)
	h.establish(browserOpts{res: trmA, device: second})
	older := append([]protocol.RosterEntry(nil), h.dev.Chain...)
	h.dev.Remove(second)

	// The removed browser, its request carrying the older roster: still admitted, as the machine
	// has heard of no removal.
	h.establish(browserOpts{res: trmA, device: second, requestRC: older})
	// The stored roster with the removal comes with the next request: refused.
	b := h.newBrowser(browserOpts{res: trmA, device: second, requestRC: h.dev.Chain})
	h.refusedForDevice(b)
	if head, _ := h.engine.roster.RosterHead(); head.Seq != 2 || len(head.Members) != 1 {
		t.Fatalf("the machine holds %+v", head)
	}
	// Then the older roster again, or none: still refused.
	for _, rc := range [][]protocol.RosterEntry{older, nil} {
		b := h.newBrowser(browserOpts{res: trmA, device: second, requestRC: rc})
		h.refusedForDevice(b)
	}
	tr, err := h.dir.LoadTrust()
	if err != nil {
		t.Fatal(err)
	}
	if head, _ := tr.Head(); head.Seq != 2 {
		t.Fatalf("the roster on disk is at %d", head.Seq)
	}
	// The browser that removed it connects as before.
	h.establish(browserOpts{res: trmA})
}

// The removed browser's open connection ends as soon as the machine learns of the removal, from
// a current browser's proof.
func TestRemovalEndsAnOpenConnection(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	second := devicetest.NewKey()
	h.dev.Add(second)
	b := h.establish(browserOpts{res: trmA, device: second})
	h.dev.Remove(second)
	h.establish(browserOpts{res: trmB})
	if got := h.waitClosed(b.cid); !strings.HasPrefix(got, "closed:") {
		t.Fatalf("the removed browser's connection: %s", got)
	}
}

func rosterTexts(t *testing.T, chain []protocol.RosterEntry) []string {
	t.Helper()
	out := make([]string, len(chain))
	for i, e := range chain {
		b, err := json.Marshal(e)
		if err != nil {
			t.Fatal(err)
		}
		out[i] = string(b)
	}
	return out
}

// The ack the engine sent at or after seq, checked against the machine's key as a browser
// checks it against its pin.
func (h *harness) expectRosterAck(seq uint32) *wire.RosterAck {
	h.t.Helper()
	return h.expectRosterAckOf(h.dev.Head.Root, 0, seq)
}

// The ack the engine sent of a head at or after seq under root, after pn replacements.
func (h *harness) expectRosterAckOf(root [32]byte, pn, seq uint32) *wire.RosterAck {
	h.t.Helper()
	m := h.find(func(v any) bool {
		a, ok := v.(*wire.RosterAck)
		return ok && a.RS >= seq && a.PN == pn
	}, fmt.Sprintf("roster.ack at %d", seq)).(*wire.RosterAck)
	rh, err := protocol.DecodeBase64URL(m.RH)
	if err != nil || len(rh) != 32 {
		h.t.Fatalf("roster.ack rh %q", m.RH)
	}
	sig, err := protocol.DecodeBase64URL(m.Sig)
	if err != nil {
		h.t.Fatal(err)
	}
	pub := h.key.Public()
	if !protocol.VerifyRosterAck(pub[:], testMachine, m.KV, pn, protocol.RosterHead{Root: root, Seq: m.RS, Hash: [32]byte(rh)}, sig) {
		h.t.Fatalf("roster.ack does not verify under the machine's key: %+v", m)
	}
	return m
}

// A tab kept open for days, its delegation under a head long gone from the chain the machine
// keeps: the machine restarting after the roster moved forgets none of the membership it saw, so
// the tab connects again as before the restart.
func TestTabOutlivesARestartAfterTheRosterMoved(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	old := h.dev.Head
	tabKey := devicetest.NewKey()
	h.establish(browserOpts{res: trmB, tab: tabKey, head: &old})
	other := devicetest.NewKey()
	for h.dev.Head.Seq < 2*protocol.RosterCheckpointEvery+8 {
		h.dev.Add(other)
		h.dev.Remove(other)
		h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, protocol.TrimRoster(h.dev.Chain))})
		h.expectRosterAck(h.dev.Head.Seq)
	}
	tr, err := h.dir.LoadTrust()
	if err != nil {
		t.Fatal(err)
	}
	if tr.Roster[0].Seq == 0 {
		t.Fatal("the machine still keeps the first entry: the test proves nothing")
	}
	h.restart()
	h.establish(browserOpts{res: trmB, tab: tabKey, head: &old})
}

// lem approve --replace: the machine's acknowledgements say so from then on, under the new
// roster's root, so one from before the replace is told from one after.
func TestAcksAfterAReplaceSayIt(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	before := h.expectRosterAckOf(h.dev.Head.Root, 0, h.dev.Head.Seq)
	prev, err := h.dir.LoadTrust()
	if err != nil {
		t.Fatal(err)
	}
	next := devicetest.New()
	nt := devstate.NewTrust(testMachine, next.Chain, nil)
	nt.Replaces(prev, time.Now().UnixMilli())
	if err := h.dir.SaveTrust(nt); err != nil {
		t.Fatal(err)
	}
	h.establish(browserOpts{res: trmA, device: next})
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, next.Chain)})
	after := h.expectRosterAckOf(next.Head.Root, 1, next.Head.Seq)
	// The ack from before verifies only as what it was: a head of the old roster, before any replace.
	sig, _ := protocol.DecodeBase64URL(before.Sig)
	rh, _ := protocol.DecodeBase64URL(before.RH)
	pub := h.key.Public()
	for _, c := range []struct {
		root [32]byte
		pn   uint32
	}{{next.Head.Root, 1}, {h.dev.Head.Root, 1}, {next.Head.Root, 0}} {
		if protocol.VerifyRosterAck(pub[:], testMachine, before.KV, c.pn, protocol.RosterHead{Root: c.root, Seq: before.RS, Hash: [32]byte(rh)}, sig) {
			t.Fatalf("the ack from before the replace verifies as pn %d under another root or count", c.pn)
		}
	}
	if after.PN != 1 {
		t.Fatalf("pn after a replace: %d", after.PN)
	}
}

// A removal delivered on its own, with no connection asked for: the removed browser's open
// connection and its tab's end at once, its next request is refused, and the machine answers
// with its new head under its own key.
func TestDeliveredRemovalEndsTheBrowserAndIsAcknowledged(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	second := devicetest.NewKey()
	h.dev.Add(second)
	own := h.establish(browserOpts{res: trmA, device: second})
	tab := h.establish(browserOpts{res: trmB, device: second, tab: devicetest.NewKey()})
	kept := h.establish(browserOpts{res: trmA})
	h.dev.Remove(second)
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	for _, b := range []*browser{own, tab} {
		if got := h.waitClosed(b.cid); !strings.HasPrefix(got, "closed:") {
			t.Fatalf("the removed browser's connection %s: %s", b.cid, got)
		}
	}
	ack := h.expectRosterAck(h.dev.Head.Seq)
	if want := protocol.EncodeBase64URL(h.dev.Head.Hash[:]); ack.RS != h.dev.Head.Seq || ack.RH != want {
		t.Fatalf("acknowledged %d %s, want %d %s", ack.RS, ack.RH, h.dev.Head.Seq, want)
	}
	h.refusedForDevice(h.newBrowser(browserOpts{res: trmA, device: second}))
	for _, s := range h.sent(kept.cid) {
		if strings.HasPrefix(s, "closed:") {
			t.Fatalf("the remover's connection ended: %v", h.sent(kept.cid))
		}
	}
}

// A removal the control plane withholds from one machine: that machine, and only that one, still
// admits the removed browser, and its signed head says it holds no removal, so the browsers show
// it unconfirmed. The delivery, once it comes, ends the browser there too.
func TestWithheldRemovalIsUnconfirmedThereOnly(t *testing.T) {
	parallel(t)
	reached := newHarness(t, harnessOpts{})
	withheld := newHarness(t, harnessOpts{dev: reached.dev})
	second := devicetest.NewKey()
	reached.dev.Add(second)
	for _, h := range []*harness{reached, withheld} {
		h.establish(browserOpts{res: trmA, device: second})
	}
	before, _ := withheld.engine.roster.RosterHead()
	reached.dev.Remove(second)
	removal := reached.dev.Head
	reached.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, reached.dev.Chain)})
	if a := reached.expectRosterAck(removal.Seq); a.RS != removal.Seq {
		t.Fatalf("the reached machine acknowledged %d", a.RS)
	}
	reached.refusedForDevice(reached.newBrowser(browserOpts{res: trmA, device: second}))
	// The other machine was sent nothing, neither by delivery nor with the request.
	withheld.establish(browserOpts{res: trmA, device: second})
	if head, _ := withheld.engine.roster.RosterHead(); head.Seq != before.Seq || head.Seq >= removal.Seq {
		t.Fatalf("the withheld machine holds %d", head.Seq)
	}
	if a := withheld.expectRosterAck(before.Seq); a.RS >= removal.Seq {
		t.Fatalf("the withheld machine acknowledged %d", a.RS)
	}
	withheld.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, reached.dev.Chain)})
	if a := withheld.expectRosterAck(removal.Seq); a.RS != removal.Seq {
		t.Fatalf("acknowledged %d once delivered", a.RS)
	}
	withheld.refusedForDevice(withheld.newBrowser(browserOpts{res: trmA, device: second}))
}

// A delivery the control plane got wrong takes nothing: an older roster, another account's, or
// none leaves the machine where it was, and its acknowledgement says so.
func TestDeliveredRosterTakesOnlyWhatExtends(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	second := devicetest.NewKey()
	h.dev.Add(second)
	h.establish(browserOpts{res: trmA, device: second})
	at, _ := h.engine.roster.RosterHead()
	older := rosterTexts(t, h.dev.Chain[:1])
	h.dev.Remove(second)
	for _, rc := range [][]string{older, rosterTexts(t, devicetest.New().Chain), {`{"x":1}`}} {
		h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rc})
	}
	h.establish(browserOpts{res: trmA, device: second, requestRC: h.dev.Chain[:2]})
	if head, _ := h.engine.roster.RosterHead(); head.Seq != at.Seq {
		t.Fatalf("the machine moved to %d", head.Seq)
	}
	if a := h.expectRosterAck(at.Seq); a.RS != at.Seq {
		t.Fatalf("acknowledged %d", a.RS)
	}
}

// One rule for a tab as for its browser: a change of roster that leaves the browser a member
// leaves its tab's connection open, with no reconnect, and its restart under the head the
// delegation names is taken.
func TestMemberTabSurvivesAnUnrelatedRosterChange(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	tab := h.establish(browserOpts{res: trmB, tab: devicetest.NewKey()})
	other := devicetest.NewKey()
	h.dev.Add(other)
	h.dev.Remove(other)
	h.session().send(&wire.RosterDeliver{Envelope: env(), RC: rosterTexts(t, h.dev.Chain)})
	h.expectRosterAck(h.dev.Head.Seq)
	for _, s := range h.sent(tab.cid) {
		if strings.HasPrefix(s, "closed:") || strings.HasPrefix(s, "error:") {
			t.Fatalf("the member's tab ended: %v", h.sent(tab.cid))
		}
	}
}
