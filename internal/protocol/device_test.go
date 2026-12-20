// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
)

type deviceVectors struct {
	Device struct {
		Pub         string `json:"pub_hex"`
		DK          string `json:"dk_hex"`
		Fingerprint string `json:"fingerprint"`
	} `json:"device"`
	Roster struct {
		Root    string `json:"root_hex"`
		Entry   string `json:"entry_json"`
		Message string `json:"message_hex"`
		Sig     string `json:"sig_hex"`
		Hash    string `json:"hash_hex"`
		Refused []struct {
			ID    string `json:"id"`
			Entry string `json:"entry_json"`
		} `json:"refused"`
	} `json:"roster"`
	Proofs []struct {
		ID         string `json:"id"`
		CPOrigin   string `json:"cp_origin"`
		CID        string `json:"cid"`
		MachineID  string `json:"machine_id"`
		KeyVersion uint32 `json:"key_version"`
		Permit     string `json:"permit"`
		Resource   string `json:"res"`
		Action     string `json:"act"`
		FPH        string `json:"fp_h_hex"`
		FPB        string `json:"fp_b_hex"`
		DK         string `json:"dk_hex"`
		RosterSeq  uint32 `json:"roster_seq"`
		RosterHead string `json:"roster_head_hex"`
		Message    string `json:"message_hex"`
		Pub        string `json:"pub_hex"`
		Sig        string `json:"sig_hex"`
		OK         bool   `json:"ok"`
	} `json:"proofs"`
	Link struct {
		RID      string `json:"rid_hex"`
		Token    string `json:"token"`
		KMac     string `json:"k_mac_hex"`
		KEnc     string `json:"k_enc_hex"`
		Hostname string `json:"hostname"`
		Machine  struct {
			Pub        string `json:"pub_hex"`
			MachineID  string `json:"machine_id"`
			KeyVersion uint32 `json:"key_version"`
			Keys       string `json:"keys_hex"`
			Nonce      string `json:"nonce_hex"`
			Sealed     string `json:"sealed_hex"`
			MAC        string `json:"mac_hex"`
		} `json:"machine"`
		Browser struct {
			Name   string `json:"name"`
			Nonce  string `json:"nonce_hex"`
			Sealed string `json:"sealed_hex"`
			MAC    string `json:"mac_hex"`
		} `json:"browser"`
		Refused []struct {
			ID     string `json:"id"`
			Side   string `json:"side"`
			Keys   string `json:"keys_hex"`
			Sealed string `json:"sealed_hex"`
			MAC    string `json:"mac_hex"`
		} `json:"refused"`
	} `json:"link"`
}

func loadDeviceVectors(t *testing.T) *deviceVectors {
	t.Helper()
	var v deviceVectors
	readVectorFile(t, "device-v1-vectors.json", &v)
	if len(v.Proofs) < 10 || len(v.Roster.Refused) < 5 || len(v.Link.Refused) < 5 {
		t.Fatal("device vectors are missing cases")
	}
	return &v
}

func TestDeviceKeyVectors(t *testing.T) {
	v := loadDeviceVectors(t)
	pub := unhex(t, v.Device.Pub)
	dk, err := DeviceIDOf(pub)
	if err != nil || hex.EncodeToString(dk[:]) != v.Device.DK || dk.Fingerprint() != v.Device.Fingerprint {
		t.Fatalf("dk %x fingerprint %s err %v", dk, dk.Fingerprint(), err)
	}
	for name, bad := range map[string][]byte{
		"compressed": append([]byte{2}, pub[1:33]...),
		"short":      pub[:64],
		"off curve":  append(append([]byte{4}, pub[1:33]...), make([]byte, 32)...),
		"identity":   make([]byte, 65),
	} {
		if _, err := DeviceIDOf(bad); err == nil {
			t.Errorf("%s: accepted as a device key", name)
		}
	}
}

func TestRosterVectors(t *testing.T) {
	v := loadDeviceVectors(t)
	e, err := ParseRosterEntry([]byte(v.Roster.Entry))
	if err != nil {
		t.Fatal(err)
	}
	msg, err := e.Message()
	if err != nil || hex.EncodeToString(msg) != v.Roster.Message {
		t.Fatalf("message %x err %v", msg, err)
	}
	head, err := VerifyRoster([]RosterEntry{e})
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(head.Hash[:]) != v.Roster.Hash || hex.EncodeToString(head.Root[:]) != v.Roster.Root || head.Seq != 0 || len(head.Members) != 1 {
		t.Fatalf("head %+v", head)
	}
	if _, ok := head.Member(DeviceID(unhex(t, v.Device.DK))); !ok {
		t.Fatal("the browser that made the roster is not on it")
	}
	// What Go writes, Go and the browser read back to the same entry.
	again, err := e.MarshalJSON()
	if err != nil {
		t.Fatal(err)
	}
	if e2, err := ParseRosterEntry(again); err != nil || e2.Sig != e.Sig || e2.By != e.By || e2.Devices[0] != e.Devices[0] {
		t.Fatalf("round trip: %v", err)
	}
	for _, r := range v.Roster.Refused {
		e, err := ParseRosterEntry([]byte(r.Entry))
		if err == nil {
			_, err = VerifyRoster([]RosterEntry{e})
		}
		if err == nil {
			t.Errorf("%s: accepted", r.ID)
		}
	}
	// A chain is read whole or not at all: this version holds one browser.
	if _, err := VerifyRoster([]RosterEntry{e, e}); err == nil {
		t.Error("two entries accepted")
	}
	if _, err := VerifyRoster(nil); err == nil {
		t.Error("an empty roster accepted")
	}
	for name, doc := range map[string]string{
		"unknown member": v.Roster.Entry[:len(v.Roster.Entry)-1] + `,"x":1}`,
		"boxes":          replaceOnce(v.Roster.Entry, `"boxes":[]`, `"boxes":[{}]`),
		"no device":      replaceOnce(v.Roster.Entry, `"device":`, `"devic":`),
	} {
		if _, err := ParseRosterEntry([]byte(doc)); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
}

func replaceOnce(s, old, new string) string {
	i := strings.Index(s, old)
	if i < 0 {
		panic("replaceOnce: " + old + " not found")
	}
	return s[:i] + new + s[i+len(old):]
}

func TestDeviceProofVectors(t *testing.T) {
	v := loadDeviceVectors(t)
	accepted := 0
	for _, c := range v.Proofs {
		m, err := DeviceProof{
			CPOrigin: c.CPOrigin, CID: c.CID, MachineID: c.MachineID, KeyVersion: c.KeyVersion,
			PermitHash: PermitHash([]byte(c.Permit)), Resource: c.Resource, Action: Action(c.Action),
			HostFingerprint: Fingerprint(unhex(t, c.FPH)), BrowserFingerprint: Fingerprint(unhex(t, c.FPB)),
			Device: DeviceID(unhex(t, c.DK)), RosterSeq: c.RosterSeq, RosterHead: [32]byte(unhex(t, c.RosterHead)),
		}.Encode()
		if err != nil || hex.EncodeToString(m) != c.Message {
			t.Errorf("%s: message %x err %v", c.ID, m, err)
			continue
		}
		if got := VerifyP256(unhex(t, c.Pub), m, unhex(t, c.Sig)); got != c.OK {
			t.Errorf("%s: verified %v, want %v", c.ID, got, c.OK)
		}
		if c.OK {
			accepted++
		}
	}
	if accepted != 2 {
		t.Fatalf("%d proofs accepted, want 2", accepted)
	}
}

func TestLinkVectors(t *testing.T) {
	v := loadDeviceVectors(t)
	k, err := ParseLinkToken(v.Link.Token)
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(k.mac) != v.Link.KMac || hex.EncodeToString(k.enc) != v.Link.KEnc || hex.EncodeToString(k.RID[:]) != v.Link.RID {
		t.Fatal("keys differ from the vector's")
	}
	mk := MachineKeys{Pub: [32]byte(unhex(t, v.Link.Machine.Pub)), MachineID: v.Link.Machine.MachineID, KeyVersion: v.Link.Machine.KeyVersion}
	hello, err := k.machineHello(mk, v.Link.Hostname, unhex(t, v.Link.Machine.Nonce))
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(hello.Keys) != v.Link.Machine.Keys || hex.EncodeToString(hello.Sealed) != v.Link.Machine.Sealed || hex.EncodeToString(hello.MAC) != v.Link.Machine.MAC {
		t.Fatalf("hello differs: %x %x %x", hello.Keys, hello.Sealed, hello.MAC)
	}
	got, name, err := k.OpenMachineHello(hello)
	if err != nil || got != mk || name != v.Link.Hostname {
		t.Fatalf("hello opened as %+v %q: %v", got, name, err)
	}
	e, err := ParseRosterEntry([]byte(v.Roster.Entry))
	if err != nil {
		t.Fatal(err)
	}
	dk := DeviceID(unhex(t, v.Device.DK))
	reply, err := k.reply(hello.Keys, v.Link.Browser.Name, dk, []RosterEntry{e}, unhex(t, v.Link.Browser.Nonce))
	if err != nil {
		t.Fatal(err)
	}
	// Go's JSON differs from the vector's only in bytes that are sealed, so the vector's own
	// reply is what must open.
	vr := LinkReply{MAC: unhex(t, v.Link.Browser.MAC), Sealed: unhex(t, v.Link.Browser.Sealed)}
	for name, r := range map[string]LinkReply{"vector": vr, "go": reply} {
		in, err := k.OpenReply(hello.Keys, r)
		if err != nil {
			t.Fatalf("%s reply: %v", name, err)
		}
		if in.Name != v.Link.Browser.Name || in.Device != dk || hex.EncodeToString(in.Head.Hash[:]) != v.Roster.Hash {
			t.Fatalf("%s reply opened as %+v", name, in)
		}
	}
	for _, r := range v.Link.Refused {
		switch r.Side {
		case "machine":
			if _, _, err := k.OpenMachineHello(LinkHello{Kind: LinkKindMachine, Keys: unhex(t, r.Keys), MAC: unhex(t, r.MAC), Sealed: unhex(t, r.Sealed)}); err == nil {
				t.Errorf("%s: accepted", r.ID)
			}
		case "browser":
			if _, err := k.OpenReply(unhex(t, r.Keys), LinkReply{MAC: unhex(t, r.MAC), Sealed: unhex(t, r.Sealed)}); err == nil {
				t.Errorf("%s: accepted", r.ID)
			}
		default:
			t.Errorf("%s: unknown side", r.ID)
		}
	}
	// Another token's keys open nothing of this one's.
	other, err := NewLinkSecret(k.RID, [16]byte{1})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := other.OpenMachineHello(hello); err == nil {
		t.Error("a hello opened under another secret")
	}
	if _, err := other.OpenReply(hello.Keys, vr); err == nil {
		t.Error("a reply opened under another secret")
	}
	for _, bad := range []string{"", "lem1_", v.Link.Token[5:], v.Link.Token + "A", "lem2_" + v.Link.Token[5:], v.Link.Token[:len(v.Link.Token)-1]} {
		if _, err := ParseLinkToken(bad); err == nil {
			t.Errorf("token %q parsed", bad)
		}
	}
}

// The control plane mints a permit for its own certificate and sends the answer itself. It has
// everything but a browser's key.
func TestPermitAloneOpensNothing(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	if err := l.AcceptAnswer(fx.sdpB, DeviceEvidence{}); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("an answer with no proof: %v", reasonOf(err))
	}
	if !isClosed(l.Done()) {
		t.Fatal("the lease outlived an answer with no proof")
	}
	if err := l.CheckPeerCertificate(testBrowserCert); err == nil {
		t.Fatal("a lease with no proof took the certificate")
	}
	if _, ok := l.Grant(); ok {
		t.Fatal("a lease with no proof grants")
	}
}

func TestDeviceProofIsForOneConnection(t *testing.T) {
	stranger := newTestDevice()
	for name, mut := range map[string]func(p *DeviceProof, d *testDevice) DeviceEvidence{
		"another connection": func(p *DeviceProof, d *testDevice) DeviceEvidence {
			p.CID = "AAAAAAAAAAAAAAAAAAAAAA"
			return d.sign(*p)
		},
		"another host certificate":    func(p *DeviceProof, d *testDevice) DeviceEvidence { p.HostFingerprint[0] ^= 1; return d.sign(*p) },
		"another browser certificate": func(p *DeviceProof, d *testDevice) DeviceEvidence { p.BrowserFingerprint[0] ^= 1; return d.sign(*p) },
		"another resource": func(p *DeviceProof, d *testDevice) DeviceEvidence {
			p.Resource = "trm_01ARZ3NDEKTSV4RRFFQ69G5FAV"
			return d.sign(*p)
		},
		"another action":  func(p *DeviceProof, d *testDevice) DeviceEvidence { p.Action = ActTerminalView; return d.sign(*p) },
		"another machine": func(p *DeviceProof, d *testDevice) DeviceEvidence { p.MachineID = "m_other"; return d.sign(*p) },
		"another origin": func(p *DeviceProof, d *testDevice) DeviceEvidence {
			p.CPOrigin = "https://other.example"
			return d.sign(*p)
		},
		"another key version": func(p *DeviceProof, d *testDevice) DeviceEvidence { p.KeyVersion++; return d.sign(*p) },
		"another permit":      func(p *DeviceProof, d *testDevice) DeviceEvidence { p.PermitHash[0] ^= 1; return d.sign(*p) },
		"an earlier head": func(p *DeviceProof, d *testDevice) DeviceEvidence {
			p.RosterHead = sha256.Sum256([]byte("the head before"))
			return d.sign(*p)
		},
		"a later sequence": func(p *DeviceProof, d *testDevice) DeviceEvidence { p.RosterSeq++; return d.sign(*p) },
		// Signed over the right head, but the answer names another: what it names is what is compared.
		"names another head": func(p *DeviceProof, d *testDevice) DeviceEvidence {
			ev := d.sign(*p)
			ev.RosterHead[0] ^= 1
			return ev
		},
		"a browser not on the roster": func(p *DeviceProof, _ *testDevice) DeviceEvidence {
			p.Device = stranger.id
			return stranger.sign(*p)
		},
		"a stranger's signature under a member's name": func(p *DeviceProof, _ *testDevice) DeviceEvidence {
			ev := stranger.sign(*p)
			return ev
		},
		"a bit of the signature": func(p *DeviceProof, d *testDevice) DeviceEvidence {
			ev := d.sign(*p)
			ev.Signature[40] ^= 1
			return ev
		},
		"half a signature": func(p *DeviceProof, d *testDevice) DeviceEvidence {
			ev := d.sign(*p)
			ev.Signature = ev.Signature[:32]
			return ev
		},
	} {
		t.Run(name, func(t *testing.T) {
			fx := newFixture(t)
			l, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid, LocalFP: sha256.Sum256([]byte("host certificate"))})
			if err != nil {
				t.Fatal(err)
			}
			d := deviceOf(l)
			p := l.DeviceProof(d.id, d.head)
			if err := l.AcceptAnswer(fx.sdpB, mut(&p, d)); reasonOf(err) != string(ReasonDevice) {
				t.Fatalf("got %v", reasonOf(err))
			}
			if !isClosed(l.Done()) {
				t.Fatal("the lease outlived a refused proof")
			}
		})
	}
	// The same lease and browser, nothing changed: admitted.
	fx := newFixture(t)
	l, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid, LocalFP: sha256.Sum256([]byte("host certificate"))})
	if err != nil {
		t.Fatal(err)
	}
	fx.establish(t, l)
	if _, ok := l.Grant(); !ok {
		t.Fatal("a proven lease does not grant")
	}
}

// A proof taken from one connection and sent on another, as a control plane that saw it could.
func TestDeviceProofReplayedOnAnotherConnection(t *testing.T) {
	fx := newFixture(t)
	first, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid, LocalFP: sha256.Sum256([]byte("host certificate 1"))})
	if err != nil {
		t.Fatal(err)
	}
	seen := proofFor(first)
	fx.establish(t, first)

	// The same machine and roster after a restart: the permit is new to it, the host's certificate
	// is another, as it is for every connection.
	v2, err := NewPermitVerifier(fx.h.v.cfg)
	if err != nil {
		t.Fatal(err)
	}
	v2.SetSession(*fx.h.v.session)
	l, err := v2.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid, LocalFP: sha256.Sum256([]byte("host certificate 2"))})
	if err != nil {
		t.Fatal(err)
	}
	if err := l.AcceptAnswer(fx.sdpB, seen); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("a replayed proof: %v", reasonOf(err))
	}
}

func TestNoRosterAdmitsNobody(t *testing.T) {
	fx := newFixture(t)
	fx.h.dev.pin(nil)
	if _, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("a machine nobody approved took a permit: %v", reasonOf(err))
	}
	// Unpinned between the permit and the answer.
	fx = newFixture(t)
	l := fx.connect(t)
	ev := proofFor(l)
	fx.h.dev.pin(nil)
	if err := l.AcceptAnswer(fx.sdpB, ev); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("got %v", reasonOf(err))
	}
}

// lem approve --replace on the machine: connections proven by the old roster end.
func TestRosterReplacedEndsItsConnections(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	fx.establish(t, l)
	next := newTestDevice()
	fx.h.dev.pin(&next.head)
	fx.h.v.PolicyChanged()
	if _, ok := l.Grant(); ok || !isClosed(l.Done()) {
		t.Fatal("a connection outlived the roster that admitted it")
	}
}

func TestRestartIsProvenByTheSameBrowser(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	fx.establish(t, l)
	if err := l.BeginRestart(); err != nil {
		t.Fatal(err)
	}
	if err := l.AcceptRestartAnswer(fx.sdpB, DeviceEvidence{}); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("a restart answer with no proof: %v", reasonOf(err))
	}
	if !isClosed(l.Done()) {
		t.Fatal("the lease outlived an unproven restart")
	}
}

// A browser's name for itself is printed in a terminal. One that holds the token can seal any
// bytes it likes; a name that could move the cursor or repaint the question is not taken.
func TestLinkReplyNameIsPlainText(t *testing.T) {
	t.Parallel()
	d := newTestDevice()
	k, err := NewLinkSecret([16]byte{1}, [16]byte{2})
	if err != nil {
		t.Fatal(err)
	}
	keys := []byte("the machine's keys")
	nonce := make([]byte, linkNonceLen)
	genesis, err := NewRosterGenesis(rand.Reader, d.key, [32]byte{9})
	if err != nil {
		t.Fatal(err)
	}
	for name, ok := range map[string]bool{
		"Firefox on Linux":         true,
		"Fenêtre à Zürich":         true,
		"":                         false,
		"Firefox\x1b[2K\rType yes": false,
		"two\nlines":               false,
		"tab\there":                false,
		"del\x7f":                  false,
		strings.Repeat("a", 65):    false,
	} {
		r, err := k.reply(keys, name, d.id, []RosterEntry{genesis}, nonce)
		if err != nil {
			t.Fatal(err)
		}
		in, err := k.OpenReply(keys, r)
		if (err == nil) != ok {
			t.Errorf("%q: %v", name, err)
		}
		if ok && (in.Name != name || in.Device != d.id) {
			t.Errorf("%q opened as %+v", name, in)
		}
	}
}
