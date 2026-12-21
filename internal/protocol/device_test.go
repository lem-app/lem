// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"math/big"
	"strings"
	"testing"
)

type deviceVectors struct {
	Device struct {
		Pub         string `json:"pub_hex"`
		DK          string `json:"dk_hex"`
		Fingerprint string `json:"fingerprint"`
	} `json:"device"`
	Other struct {
		Pub    string `json:"pub_hex"`
		BoxPub string `json:"box_pub_hex"`
		DK     string `json:"dk_hex"`
	} `json:"other_device"`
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
		Add struct {
			Entry   string `json:"entry_json"`
			Message string `json:"message_hex"`
			Hash    string `json:"hash_hex"`
		} `json:"add"`
		ChainRefused []struct {
			ID      string   `json:"id"`
			Entries []string `json:"entries_json"`
		} `json:"chain_refused"`
		OfferHead []struct {
			ID        string   `json:"id"`
			Entries   []string `json:"entries_json"`
			RosterSeq uint32   `json:"roster_seq"`
			Head      string   `json:"roster_head_hex"`
			OK        bool     `json:"ok"`
		} `json:"offer_head"`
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
		Secret   string `json:"secret_hex"`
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
		Added struct {
			Name       string `json:"name"`
			Keys       string `json:"keys_hex"`
			HelloNonce string `json:"hello_nonce_hex"`
			HelloSeal  string `json:"hello_sealed_hex"`
			HelloMAC   string `json:"hello_mac_hex"`
			ReplySeal  string `json:"reply_sealed_hex"`
			ReplyMAC   string `json:"reply_mac_hex"`
			Refused    []struct {
				ID     string `json:"id"`
				Side   string `json:"side"`
				Keys   string `json:"keys_hex"`
				Sealed string `json:"sealed_hex"`
				MAC    string `json:"mac_hex"`
			} `json:"refused"`
		} `json:"added_browser"`
		Enrolling struct {
			Link       string `json:"link"`
			KMac       string `json:"k_mac_hex"`
			KEnc       string `json:"k_enc_hex"`
			Keys       string `json:"keys_hex"`
			HelloNonce string `json:"hello_nonce_hex"`
			HelloSeal  string `json:"hello_sealed_hex"`
			HelloMAC   string `json:"hello_mac_hex"`
			ReplySeal  string `json:"reply_sealed_hex"`
			ReplyMAC   string `json:"reply_mac_hex"`
			Refused    []struct {
				ID     string `json:"id"`
				Side   string `json:"side"`
				Keys   string `json:"keys_hex"`
				Sealed string `json:"sealed_hex"`
				MAC    string `json:"mac_hex"`
			} `json:"refused"`
		} `json:"enrolling_machine"`
	} `json:"link"`
}

func loadDeviceVectors(t *testing.T) *deviceVectors {
	t.Helper()
	var v deviceVectors
	readVectorFile(t, "device-v1-vectors.json", &v)
	if len(v.Proofs) < 10 || len(v.Roster.Refused) < 5 || len(v.Link.Refused) < 5 || len(v.Roster.ChainRefused) < 10 || len(v.Link.Added.Refused) < 5 || len(v.Link.Enrolling.Refused) < 4 {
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
	// The second entry: the first browser adds another.
	add, err := ParseRosterEntry([]byte(v.Roster.Add.Entry))
	if err != nil {
		t.Fatal(err)
	}
	if m, err := add.Message(); err != nil || hex.EncodeToString(m) != v.Roster.Add.Message {
		t.Fatalf("add message %x err %v", m, err)
	}
	two, err := VerifyRoster([]RosterEntry{e, add})
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(two.Hash[:]) != v.Roster.Add.Hash || two.Seq != 1 || len(two.Members) != 2 || two.Root != head.Root {
		t.Fatalf("head after the add %+v", two)
	}
	if _, ok := two.Member(DeviceID(unhex(t, v.Other.DK))); !ok {
		t.Fatal("the added browser is not on the roster")
	}
	if ext, err := ExtendRoster(head, []RosterEntry{add}); err != nil || ext.Hash != two.Hash {
		t.Fatalf("the add does not extend the first entry's head: %v", err)
	}
	// A holder of the longer roster is not taken back, and is not given the same entry twice.
	if _, err := ExtendRoster(two, []RosterEntry{add}); err == nil {
		t.Error("an entry extended the head it made")
	}
	if _, err := ExtendRoster(two, []RosterEntry{e}); err == nil {
		t.Error("the first entry extended a later head")
	}
	for _, r := range v.Roster.ChainRefused {
		entries := make([]RosterEntry, len(r.Entries))
		var err error
		for i, raw := range r.Entries {
			if entries[i], err = ParseRosterEntry([]byte(raw)); err != nil {
				break
			}
		}
		if err == nil {
			_, err = VerifyRoster(entries)
		}
		if err == nil {
			t.Errorf("chain %s: accepted", r.ID)
		}
	}
	if _, err := VerifyRoster(nil); err == nil {
		t.Error("an empty roster accepted")
	}
	if len(v.Roster.OfferHead) < 5 {
		t.Fatalf("%d offer-head cases", len(v.Roster.OfferHead))
	}
	for _, c := range v.Roster.OfferHead {
		entries := make([]RosterEntry, len(c.Entries))
		for i, raw := range c.Entries {
			var err error
			if entries[i], err = ParseRosterEntry([]byte(raw)); err != nil {
				t.Fatalf("offer head %s: %v", c.ID, err)
			}
		}
		if got := ChainEndsAt(entries, c.RosterSeq, [32]byte(unhex(t, c.Head))); got != c.OK {
			t.Errorf("offer head %s: ends at the signed head %v, want %v", c.ID, got, c.OK)
		}
	}
	for name, doc := range map[string]string{
		"unknown member": v.Roster.Entry[:len(v.Roster.Entry)-1] + `,"x":1}`,
		"boxes":          replaceOnce(v.Roster.Entry, `"boxes":[{`, `"boxes":[{},{`),
		"box member":     replaceOnce(v.Roster.Entry, `"boxes":[{`, `"boxes":[{"to":"`+EncodeBase64URL(make([]byte, 32))+`","sealed":"AA","x":1},{`),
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

// The delegation as another implementation built it: the same bytes signed, the same binding,
// and the tab's proof taken only with it.
func TestDelegationVector(t *testing.T) {
	var f struct {
		Device struct {
			Pub string `json:"pub_hex"`
		} `json:"device"`
		D struct {
			TabPub     string `json:"tab_pub_hex"`
			O          string `json:"o_hex"`
			Binding    string `json:"binding_hex"`
			CPOrigin   string `json:"cp_origin"`
			TabOrigin  string `json:"t_origin"`
			MachineID  string `json:"machine_id"`
			Resource   string `json:"res"`
			NotAfterMs uint64 `json:"not_after_ms"`
			DK         string `json:"dk_hex"`
			RosterSeq  uint32 `json:"roster_seq"`
			RosterHead string `json:"roster_head_hex"`
			Message    string `json:"message_hex"`
			Sig        string `json:"sig_hex"`
			DG         string `json:"dg"`
			ProofSig   string `json:"proof_sig_hex"`
		} `json:"delegation"`
		Proofs []struct {
			ID      string `json:"id"`
			Message string `json:"message_hex"`
		} `json:"proofs"`
	}
	readVectorFile(t, "device-v1-vectors.json", &f)
	v := f.D
	d, err := ParseDelegation(v.DG)
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(d.TabKey[:]) != v.TabPub || hex.EncodeToString(d.O[:]) != v.O || d.TabOrigin != v.TabOrigin ||
		d.NotAfterMs != v.NotAfterMs || hex.EncodeToString(d.Signature[:]) != v.Sig {
		t.Fatalf("parsed %+v", d)
	}
	binding, err := TabBinding(d.O, d.TabKey[:])
	if err != nil || hex.EncodeToString(binding[:]) != v.Binding {
		t.Fatalf("binding %x, %v", binding, err)
	}
	m := DelegationMessage{CPOrigin: v.CPOrigin, TabOrigin: v.TabOrigin, Binding: binding, MachineID: v.MachineID, Resource: v.Resource,
		NotAfterMs: v.NotAfterMs, Device: DeviceID(unhex(t, v.DK)), RosterSeq: v.RosterSeq, RosterHead: [32]byte(unhex(t, v.RosterHead))}
	msg, err := m.Encode()
	if err != nil || hex.EncodeToString(msg) != v.Message {
		t.Fatalf("message %x, %v", msg, err)
	}
	if !VerifyP256(unhex(t, f.Device.Pub), msg, d.Signature[:]) {
		t.Fatal("the browser's signature over the delegation")
	}
	back, err := d.Encode()
	if err != nil || EncodeBase64URL(back) != v.DG {
		t.Fatal("the delegation does not encode back to itself")
	}
	for _, p := range f.Proofs {
		if p.ID == "terminal" && !VerifyP256(d.TabKey[:], unhex(t, p.Message), unhex(t, v.ProofSig)) {
			t.Fatal("the tab's signature over the proof")
		}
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
	reply, err := k.reply(hello.Keys, v.Link.Browser.Name, dk, []RosterEntry{e}, nil, "", nil, unhex(t, v.Link.Browser.Nonce))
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
	// Between two browsers, with the same token.
	a := v.Link.Added
	od := RosterDevice{Sig: [P256PublicKeyLen]byte(unhex(t, v.Other.Pub)), Box: [P256PublicKeyLen]byte(unhex(t, v.Other.BoxPub))}
	bh, err := k.browserHello(od, a.Name, unhex(t, a.HelloNonce))
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(bh.Keys) != a.Keys || hex.EncodeToString(bh.Sealed) != a.HelloSeal || hex.EncodeToString(bh.MAC) != a.HelloMAC {
		t.Fatalf("browser hello differs: %x %x %x", bh.Keys, bh.Sealed, bh.MAC)
	}
	if d, name, err := k.OpenBrowserHello(bh); err != nil || d != od || name != a.Name {
		t.Fatalf("browser hello opened as %q: %v", name, err)
	}
	// Neither kind's hello opens as the other's.
	if _, _, err := k.OpenMachineHello(bh); err == nil {
		t.Error("a browser's hello opened as a machine's")
	}
	if _, _, err := k.OpenBrowserHello(hello); err == nil {
		t.Error("a machine's hello opened as a browser's")
	}
	add, err := ParseRosterEntry([]byte(v.Roster.Add.Entry))
	if err != nil {
		t.Fatal(err)
	}
	br, err := k.BrowserReply(bh.Keys, v.Link.Browser.Name, dk, []RosterEntry{e, add}, []LinkMachine{{Keys: mk, Hostname: v.Link.Hostname}}, "lem.test")
	if err != nil {
		t.Fatal(err)
	}
	vbr := LinkReply{MAC: unhex(t, a.ReplyMAC), Sealed: unhex(t, a.ReplySeal)}
	for name, r := range map[string]LinkReply{"vector": vbr, "go": br} {
		in, machines, err := k.OpenBrowserReply(bh.Keys, r)
		if err != nil {
			t.Fatalf("%s browser reply: %v", name, err)
		}
		if in.Device != dk || hex.EncodeToString(in.Head.Hash[:]) != v.Roster.Add.Hash || len(in.Roster) != 2 ||
			len(machines) != 1 || machines[0].Keys != mk || machines[0].Hostname != v.Link.Hostname || in.Suffix != "lem.test" {
			t.Fatalf("%s browser reply opened as %+v %+v", name, in, machines)
		}
		// A machine takes no reply that was made for a browser.
		if _, err := k.OpenReply(bh.Keys, r); err == nil {
			t.Errorf("%s: a reply to a browser opened at a machine", name)
		}
	}
	// And a browser takes none that was made for a machine.
	if _, _, err := k.OpenBrowserReply(hello.Keys, vr); err == nil {
		t.Error("a reply to a machine opened at a browser")
	}
	for _, r := range a.Refused {
		switch r.Side {
		case "hello":
			if _, _, err := k.OpenBrowserHello(LinkHello{Kind: LinkKindBrowser, Keys: unhex(t, r.Keys), MAC: unhex(t, r.MAC), Sealed: unhex(t, r.Sealed)}); err == nil {
				t.Errorf("added browser %s: accepted", r.ID)
			}
		case "reply":
			if _, _, err := k.OpenBrowserReply(unhex(t, r.Keys), LinkReply{MAC: unhex(t, r.MAC), Sealed: unhex(t, r.Sealed)}); err == nil {
				t.Errorf("added browser %s: accepted", r.ID)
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
		"another head at the same sequence": func(p *DeviceProof, d *testDevice) DeviceEvidence {
			p.RosterHead = sha256.Sum256([]byte("another roster"))
			return d.sign(*p)
		},
		// A later roster is taken only with the entries that lead to it.
		"a later sequence and nothing to show for it": func(p *DeviceProof, d *testDevice) DeviceEvidence {
			p.RosterSeq++
			return d.sign(*p)
		},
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
	fx.h.dev.pin(next.chain)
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

	// Two browsers on the roster. A restart of one's connection, answered with the other's
	// proof, valid in every other way: the connection stays the browser's that opened it.
	fx = newFixture(t)
	second := newTestKey()
	fx.h.dev.add(second)
	fx.h.dev.pin(fx.h.dev.chain)
	l = fx.connect(t)
	fx.establish(t, l)
	if err := l.BeginRestart(); err != nil {
		t.Fatal(err)
	}
	if err := l.AcceptRestartAnswer(fx.sdpB, second.sign(l.DeviceProof(second.id, second.head))); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("a restart answered by another member: %v", reasonOf(err))
	}
	if !isClosed(l.Done()) {
		t.Fatal("the lease outlived a restart proven by another browser")
	}
	// The same, by the browser that opened it: taken.
	fx = newFixture(t)
	second = newTestKey()
	fx.h.dev.add(second)
	fx.h.dev.pin(fx.h.dev.chain)
	l = fx.connect(t)
	fx.establish(t, l)
	if err := l.BeginRestart(); err != nil {
		t.Fatal(err)
	}
	if err := l.AcceptRestartAnswer(fx.sdpB, proofFor(l)); err != nil {
		t.Fatalf("a restart proven by its own browser: %v", err)
	}
}

// A browser on the roster adds another, with no step at the machine. The machine learns of it
// from the entries the new browser brings, and takes only entries its own roster's browsers
// signed, in order, up to the head the proof names.
func TestRosterGrowsOnlyByItsMembers(t *testing.T) {
	type world struct {
		fx     *fixture
		first  *testDevice
		second *testDevice
		add    RosterEntry
	}
	// The machine holds the first entry; the first browser has since added a second.
	setup := func(t *testing.T) world {
		fx := newFixture(t)
		w := world{fx: fx, first: fx.h.dev, second: newTestKey()}
		w.add = w.first.add(w.second)
		return w
	}
	held := func(w world) uint32 {
		h, _ := w.first.RosterHead()
		return h.Seq
	}
	with := func(ev DeviceEvidence, entries ...RosterEntry) DeviceEvidence {
		ev.Roster = entries
		return ev
	}

	t.Run("the added browser brings its entry", func(t *testing.T) {
		w := setup(t)
		l := w.fx.connect(t)
		if err := l.AcceptAnswer(w.fx.sdpB, with(w.second.sign(l.DeviceProof(w.second.id, w.second.head)), w.add)); err != nil {
			t.Fatal(err)
		}
		if held(w) != 1 {
			t.Fatal("the machine did not keep the longer roster")
		}
		// The first browser, still signing under the head before: it is on the roster, and that
		// head is one the roster went through.
		l2 := w.fx.reconnect(t)
		old := RosterHead{Seq: 0, Hash: mustHash(t, w.first.chain[0])}
		if err := l2.AcceptAnswer(w.fx.sdpB, w.first.sign(l2.DeviceProof(w.first.id, old))); err != nil {
			t.Fatalf("a browser behind the machine: %v", err)
		}
	})
	for name, ev := range map[string]func(w world, l *ConnectionLease) DeviceEvidence{
		"no entry with it": func(w world, l *ConnectionLease) DeviceEvidence {
			return w.second.sign(l.DeviceProof(w.second.id, w.second.head))
		},
		"an entry signed by a stranger": func(w world, l *ConnectionLease) DeviceEvidence {
			stranger := newTestKey()
			e, err := NewRosterAdd(rand.Reader, stranger.key, RosterHead{Root: w.first.head.Root, Seq: 0, Hash: mustHash(t, w.first.chain[0])},
				stranger.member(), [32]byte{})
			if err != nil {
				t.Fatal(err)
			}
			h := mustHash(t, e)
			return with(stranger.sign(l.DeviceProof(stranger.id, RosterHead{Seq: 1, Hash: h})), e)
		},
		"the control plane adds itself with a member's name on the entry": func(w world, l *ConnectionLease) DeviceEvidence {
			stranger := newTestKey()
			e, err := NewRosterAdd(rand.Reader, stranger.key, RosterHead{Root: w.first.head.Root, Seq: 0, Hash: mustHash(t, w.first.chain[0])},
				stranger.member(), [32]byte{})
			if err != nil {
				t.Fatal(err)
			}
			e.By = w.first.id
			h := mustHash(t, e)
			return with(stranger.sign(l.DeviceProof(stranger.id, RosterHead{Seq: 1, Hash: h})), e)
		},
		"entries that end at another head than the proof names": func(w world, l *ConnectionLease) DeviceEvidence {
			third := newTestKey()
			e2 := w.first.add(third)
			// Signed under sequence 1; the entries go on to 2.
			return with(w.second.sign(l.DeviceProof(w.second.id, RosterHead{Seq: 1, Hash: mustHash(t, w.add)})), w.add, e2)
		},
		"entries for another roster": func(w world, l *ConnectionLease) DeviceEvidence {
			a, b := newTestDevice(), newTestKey()
			e := a.add(b)
			return with(b.sign(l.DeviceProof(b.id, b.head)), e)
		},
		"the first entry again": func(w world, l *ConnectionLease) DeviceEvidence {
			return with(w.second.sign(l.DeviceProof(w.second.id, w.second.head)), w.first.chain[0], w.add)
		},
	} {
		t.Run(name, func(t *testing.T) {
			w := setup(t)
			l := w.fx.connect(t)
			if err := l.AcceptAnswer(w.fx.sdpB, ev(w, l)); reasonOf(err) != string(ReasonDevice) {
				t.Fatalf("got %v", reasonOf(err))
			}
			if held(w) != 0 {
				t.Fatal("the machine's roster moved")
			}
		})
	}

	// Two rosters with the same beginning: the first browser added one browser in one place and
	// another in another. The machine holds the first of the two it was shown.
	t.Run("fork", func(t *testing.T) {
		w := setup(t)
		l := w.fx.connect(t)
		if err := l.AcceptAnswer(w.fx.sdpB, with(w.second.sign(l.DeviceProof(w.second.id, w.second.head)), w.add)); err != nil {
			t.Fatal(err)
		}
		branch := &testDevice{key: w.first.key, pub: w.first.pub, id: w.first.id, chain: w.first.chain[:1]}
		branch.head, _ = VerifyRoster(branch.chain)
		other := newTestKey()
		e := branch.add(other)

		// The browser of the other branch is nobody here, and its entry does not extend the head.
		l = w.fx.reconnect(t)
		if err := l.AcceptAnswer(w.fx.sdpB, with(other.sign(l.DeviceProof(other.id, other.head)), e)); reasonOf(err) != string(ReasonDevice) {
			t.Fatalf("the other branch's browser: %v", reasonOf(err))
		}
		// A relay that only claims another head, with no member's signature under it, is not
		// believed that a fork exists.
		l = w.fx.reconnect(t)
		forged := w.first.sign(l.DeviceProof(w.first.id, w.first.head))
		forged.RosterHead = other.head.Hash
		if err := l.AcceptAnswer(w.fx.sdpB, forged); reasonOf(err) != string(ReasonDevice) || w.first.forks != 0 {
			t.Fatalf("a claimed head: %v, %d fork(s) recorded", reasonOf(err), w.first.forks)
		}
		// The member itself signing under the other branch's head: refused, and recorded.
		l = w.fx.reconnect(t)
		if err := l.AcceptAnswer(w.fx.sdpB, w.first.sign(l.DeviceProof(w.first.id, other.head))); reasonOf(err) != string(ReasonDevice) {
			t.Fatalf("a member on the other branch: %v", reasonOf(err))
		}
		if w.first.forks != 1 {
			t.Fatalf("%d fork(s) recorded, want 1", w.first.forks)
		}
		if held(w) != 1 {
			t.Fatal("the machine's roster moved")
		}
	})

	// A relay that kept the answer of a connection from before the second browser was added
	// cannot take the machine back with it.
	t.Run("never back", func(t *testing.T) {
		w := setup(t)
		l := w.fx.connect(t)
		if err := l.AcceptAnswer(w.fx.sdpB, with(w.second.sign(l.DeviceProof(w.second.id, w.second.head)), w.add)); err != nil {
			t.Fatal(err)
		}
		l = w.fx.reconnect(t)
		old := RosterHead{Seq: 0, Hash: mustHash(t, w.first.chain[0])}
		if err := l.AcceptAnswer(w.fx.sdpB, with(w.first.sign(l.DeviceProof(w.first.id, old)), w.first.chain[0])); err != nil {
			t.Fatalf("a member behind: %v", err)
		}
		if h, _ := w.first.RosterHead(); h.Seq != 1 || len(h.Members) != 2 {
			t.Fatalf("the machine went back to %+v", h)
		}
	})
}

// Entries built here, not parsed: what a holder checks of an entry does not rest on the parser
// having refused it first.
func TestRosterAddRules(t *testing.T) {
	first, second := newTestDevice(), newTestKey()
	sign := func(e RosterEntry) RosterEntry {
		m, err := e.Message()
		if err != nil {
			// Nothing to sign: a holder refuses it unsigned.
			return e
		}
		sig, err := SignP256(rand.Reader, first.key, m)
		if err != nil {
			t.Fatal(err)
		}
		e.Sig = [P256SignatureLen]byte(sig)
		return e
	}
	base := RosterEntry{Root: first.head.Root, Seq: 1, Prev: first.head.Hash, Op: RosterAdd,
		Devices: []RosterDevice{second.member()}, Boxes: []RosterBox{{To: second.id, Sealed: []byte{1, 2, 3}}}, By: first.id}
	// The box is taken unopened: a machine bounds it and reads nothing.
	if _, err := ExtendRoster(first.head, []RosterEntry{sign(base)}); err != nil {
		t.Fatalf("a member's add: %v", err)
	}
	for name, mut := range map[string]func(e *RosterEntry){
		"remove":     func(e *RosterEntry) { e.Op = RosterRemove },
		"checkpoint": func(e *RosterEntry) { e.Op = RosterCheckpoint },
		"two devices": func(e *RosterEntry) {
			e.Devices = append(e.Devices, newTestKey().member())
		},
		"another epoch": func(e *RosterEntry) { e.Epoch = 1 },
		"a box for somebody else": func(e *RosterEntry) {
			e.Boxes = []RosterBox{{To: first.id, Sealed: []byte{1}}}
		},
		"two boxes": func(e *RosterEntry) {
			e.Boxes = []RosterBox{{To: second.id, Sealed: []byte{1}}, {To: second.id, Sealed: []byte{2}}}
		},
		"no box: the added browser left without the account key": func(e *RosterEntry) { e.Boxes = nil },
		"a box key that is no key":                               func(e *RosterEntry) { e.Devices[0].Box[64] ^= 1 },
		"no box key":                                             func(e *RosterEntry) { e.Devices[0].Box = [P256PublicKeyLen]byte{} },
	} {
		e := base
		e.Devices = append([]RosterDevice(nil), base.Devices...)
		mut(&e)
		if _, err := ExtendRoster(first.head, []RosterEntry{sign(e)}); err == nil {
			t.Errorf("%s: taken", name)
		}
	}
	// Full: the bound on a roster's browsers holds at the last place.
	d := newTestDevice()
	for len(d.head.Members) < MaxRosterMembers {
		d.add(newTestKey())
	}
	over := newTestKey()
	e, err := NewRosterAdd(rand.Reader, d.key, d.head, over.member(), d.a)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ExtendRoster(d.head, []RosterEntry{e}); err == nil {
		t.Error("a browser past the bound was added")
	}
}

func mustHash(t *testing.T, e RosterEntry) [32]byte {
	t.Helper()
	h, err := e.Hash()
	if err != nil {
		t.Fatal(err)
	}
	return h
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
	genesis, err := NewRosterGenesis(rand.Reader, d.key, d.member().Box, d.a, [32]byte{9})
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
		r, err := k.reply(keys, name, d.id, []RosterEntry{genesis}, nil, "", nil, nonce)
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

// The bare line's ceremony: a secret the machine made and showed, for a machine not enrolled yet.
func TestEnrollingLinkVectors(t *testing.T) {
	v := loadDeviceVectors(t)
	en := v.Link.Enrolling
	rid, secret := [16]byte(unhex(t, v.Link.RID)), [16]byte(unhex(t, v.Link.Secret))
	k, err := NewShownLinkSecret(rid, secret)
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(k.mac) != en.KMac || hex.EncodeToString(k.enc) != en.KEnc {
		t.Fatal("shown keys differ from the vector's")
	}
	if got := ShownLink("https://app.lem.test", rid, secret); got != en.Link {
		t.Fatalf("link %q", got)
	}
	mk := MachineKeys{Pub: [32]byte(unhex(t, v.Link.Machine.Pub))}
	hello, err := k.machineHello(mk, v.Link.Hostname, unhex(t, en.HelloNonce))
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(hello.Keys) != en.Keys || hex.EncodeToString(hello.Sealed) != en.HelloSeal || hex.EncodeToString(hello.MAC) != en.HelloMAC {
		t.Fatalf("hello differs: %x %x %x", hello.Keys, hello.Sealed, hello.MAC)
	}
	if got, name, err := k.OpenMachineHello(hello); err != nil || !got.Enrolling() || got.Pub != mk.Pub || name != v.Link.Hostname {
		t.Fatalf("hello opened as %+v %q: %v", got, name, err)
	}
	in, err := k.OpenReply(hello.Keys, LinkReply{MAC: unhex(t, en.ReplyMAC), Sealed: unhex(t, en.ReplySeal)})
	if err != nil {
		t.Fatal(err)
	}
	want := LinkEnrol{MachineID: "m_01JTESTMACHINE0000000000000", KeyVersion: 1, Owner: "u_01JTESTOWNER00000000000000", Tenant: "t_01JTESTTENANT0000000000000"}
	if in.Enrol == nil || *in.Enrol != want || in.Device != DeviceID(unhex(t, v.Device.DK)) {
		t.Fatalf("reply opened as %+v", in)
	}
	// The token's keys, the same rid and secret: they open nothing of this ceremony.
	tk, err := NewLinkSecret(rid, secret)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := tk.OpenMachineHello(hello); err == nil {
		t.Fatal("a shown link's hello opened under the token's keys")
	}
	for _, r := range en.Refused {
		switch r.Side {
		case "hello":
			if _, _, err := k.OpenMachineHello(LinkHello{Kind: LinkKindMachine, Keys: unhex(t, r.Keys), MAC: unhex(t, r.MAC), Sealed: unhex(t, r.Sealed)}); err == nil {
				t.Errorf("%s: accepted", r.ID)
			}
		case "reply":
			if _, err := k.OpenReply(unhex(t, r.Keys), LinkReply{MAC: unhex(t, r.MAC), Sealed: unhex(t, r.Sealed)}); err == nil {
				t.Errorf("%s: accepted", r.ID)
			}
		default:
			t.Errorf("%s: unknown side", r.ID)
		}
	}
	// An enrolled machine's reply never carries an enrollment, and an enrolling machine's
	// always does: built here, so a reply for the one cannot be played to the other.
	e, err := ParseRosterEntry([]byte(v.Roster.Entry))
	if err != nil {
		t.Fatal(err)
	}
	enrolled := MachineKeys{Pub: mk.Pub, MachineID: "m_1", KeyVersion: 1}
	ek, _ := enrolled.Encode()
	r, err := k.EnrolReply(ek, "b", DeviceID(unhex(t, v.Device.DK)), []RosterEntry{e}, want)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := k.OpenReply(ek, r); err == nil {
		t.Fatal("an enrollment opened for an enrolled machine")
	}
}

func TestMachineKeysEnrolling(t *testing.T) {
	pub := [32]byte(ed25519.NewKeyFromSeed(make([]byte, 32)).Public().(ed25519.PublicKey))
	for _, m := range []MachineKeys{{Pub: pub, MachineID: "m_1"}, {Pub: pub, KeyVersion: 1}} {
		if _, err := m.Encode(); err == nil {
			t.Errorf("%+v encoded", m)
		}
	}
	b, err := MachineKeys{Pub: pub}.Encode()
	if err != nil || len(b) != 38 {
		t.Fatalf("%x %v", b, err)
	}
	if m, err := ParseMachineKeys(b); err != nil || !m.Enrolling() {
		t.Fatalf("%+v %v", m, err)
	}
	// An empty id with a key version, or an id with version 0, is neither kind.
	for _, bad := range [][]byte{
		append(append(append([]byte(nil), pub[:]...), 0, 0), 0, 0, 0, 1),
		append(append(append([]byte(nil), pub[:]...), 0, 1, 'm'), 0, 0, 0, 0),
	} {
		if _, err := ParseMachineKeys(bad); err == nil {
			t.Errorf("%x parsed", bad)
		}
	}
}

// A name with a bidi override or isolate, or a zero-width character, reads as another where it is
// shown: neither side sends one, and neither takes one.
func TestLinkNamesRefuseFormatCharacters(t *testing.T) {
	for _, name := range []string{"box\u202etxt.exe", "a\u2066b\u2069", "zw\u200bj", "bom\ufeff", "c1\u0085"} {
		if validLinkName(name) {
			t.Errorf("%q accepted", name)
		}
	}
	if !validLinkName("Büro-Rechner") || !validLinkName("box") {
		t.Fatal("plain names refused")
	}
}

// Only the low s of a P-256 signature is taken, every signer gives it, and an entry's hash is of
// what was signed: a second signature (r, n−s), which anyone can make from the first, is refused,
// and were it taken it would be the same entry, never a fork.
func TestP256LowSOnly(t *testing.T) {
	k, pub, err := GenerateP256()
	if err != nil {
		t.Fatal(err)
	}
	n := elliptic.P256().Params().N
	half := new(big.Int).Rsh(n, 1)
	msg := []byte("lem low s")
	for i := 0; i < 64; i++ {
		sig, err := SignP256(rand.Reader, k, msg)
		if err != nil {
			t.Fatal(err)
		}
		if new(big.Int).SetBytes(sig[32:]).Cmp(half) > 0 {
			t.Fatal("a high s signed")
		}
		if !VerifyP256(pub, msg, sig) {
			t.Fatal("the low s refused")
		}
		twin := append([]byte(nil), sig...)
		new(big.Int).Sub(n, new(big.Int).SetBytes(sig[32:])).FillBytes(twin[32:])
		if VerifyP256(pub, msg, twin) {
			t.Fatal("the high-s twin taken")
		}
	}
	d := newTestDevice()
	e := d.chain[0]
	twin := e
	new(big.Int).Sub(n, new(big.Int).SetBytes(e.Sig[32:])).FillBytes(twin.Sig[32:])
	h1, _ := e.Hash()
	h2, _ := twin.Hash()
	if h1 != h2 {
		t.Fatal("an entry's hash depends on its signature")
	}
	if _, err := VerifyRoster([]RosterEntry{twin}); err == nil {
		t.Fatal("a high-s first entry taken")
	}
}
