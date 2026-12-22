// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
)

type linkCeremony struct {
	Link       string `json:"link"`
	KMac       string `json:"k_mac_hex"`
	KEnc       string `json:"k_enc_hex"`
	HelloNonce string `json:"hello_nonce_hex"`
	HelloSeal  string `json:"hello_sealed_hex"`
	HelloMAC   string `json:"hello_mac_hex"`
	ReplyNonce string `json:"reply_nonce_hex"`
	ReplySeal  string `json:"reply_sealed_hex"`
	ReplyMAC   string `json:"reply_mac_hex"`
	Refused    []struct {
		ID     string `json:"id"`
		Side   string `json:"side"`
		Keys   string `json:"keys_hex"`
		Sealed string `json:"sealed_hex"`
		MAC    string `json:"mac_hex"`
	} `json:"refused"`
}

type linkVectors struct {
	RID      string       `json:"rid_hex"`
	Secret   string       `json:"secret_hex"`
	Token    string       `json:"token"`
	Hostname string       `json:"hostname"`
	Name     string       `json:"name"`
	Keys     string       `json:"keys_hex"`
	Enrol    string       `json:"enrol"`
	Line     linkCeremony `json:"line"`
	Shown    linkCeremony `json:"shown"`
}

func loadLinkVectors(t *testing.T) linkVectors {
	t.Helper()
	var v struct {
		Link linkVectors `json:"link"`
	}
	readVectorFile(t, "sealed-v1-vectors.json", &v)
	if len(v.Link.Line.Refused) < 8 || len(v.Link.Shown.Refused) < 10 {
		t.Fatal("link vectors are missing cases")
	}
	return v.Link
}

// Both ways a machine is added: the line's token, which a browser made, and the link the machine
// shows, whose keys are apart from the token's.
func TestEnrollingLinkVectors(t *testing.T) {
	v := loadLinkVectors(t)
	rid, secret := [16]byte(unhex(t, v.RID)), [16]byte(unhex(t, v.Secret))
	line, err := ParseLinkToken(v.Token)
	if err != nil || LinkToken(rid, secret) != v.Token {
		t.Fatalf("token: %v", err)
	}
	shown, err := NewShownLinkSecret(rid, secret)
	if err != nil {
		t.Fatal(err)
	}
	if got := ShownLink("https://app.lem.test", rid, secret); got != v.Shown.Link {
		t.Fatalf("link %q", got)
	}
	keys := unhex(t, v.Keys)
	mk := MachineKeys{Pub: [32]byte(keys[:32])}
	var e struct {
		MachineID  string `json:"machine_id"`
		KeyVersion uint32 `json:"key_version"`
		Owner      string `json:"owner"`
		Tenant     string `json:"tenant"`
	}
	if err := json.Unmarshal([]byte(v.Enrol), &e); err != nil {
		t.Fatal(err)
	}
	want := LinkEnrol{MachineID: e.MachineID, KeyVersion: e.KeyVersion, Owner: e.Owner, Tenant: e.Tenant}
	for name, c := range map[string]struct {
		k, other LinkSecret
		v        linkCeremony
	}{"line": {line, shown, v.Line}, "shown": {shown, line, v.Shown}} {
		t.Run(name, func(t *testing.T) {
			k := c.k
			if hex.EncodeToString(k.mac) != c.v.KMac || hex.EncodeToString(k.enc) != c.v.KEnc {
				t.Fatal("keys differ from the vector's")
			}
			hello, err := k.machineHello(mk, v.Hostname, unhex(t, c.v.HelloNonce))
			if err != nil {
				t.Fatal(err)
			}
			if hex.EncodeToString(hello.Keys) != v.Keys || hex.EncodeToString(hello.Sealed) != c.v.HelloSeal || hex.EncodeToString(hello.MAC) != c.v.HelloMAC {
				t.Fatalf("hello differs: %x %x %x", hello.Keys, hello.Sealed, hello.MAC)
			}
			if got, host, err := k.OpenMachineHello(hello); err != nil || !got.Enrolling() || got != mk || host != v.Hostname {
				t.Fatalf("hello opened as %+v %q: %v", got, host, err)
			}
			reply, err := k.enrolReply(hello.Keys, v.Name, want, unhex(t, c.v.ReplyNonce))
			if err != nil {
				t.Fatal(err)
			}
			vr := LinkReply{MAC: unhex(t, c.v.ReplyMAC), Sealed: unhex(t, c.v.ReplySeal)}
			for from, r := range map[string]LinkReply{"vector": vr, "go": reply} {
				if in, err := k.OpenReply(hello.Keys, r); err != nil || in.Name != v.Name || in.Enrol != want {
					t.Fatalf("%s reply opened as %+v: %v", from, in, err)
				}
			}
			// The same rid and secret, carried the other way: nothing of this ceremony opens.
			if _, _, err := c.other.OpenMachineHello(hello); err == nil {
				t.Error("the hello opened under the other way's keys")
			}
			if _, err := c.other.OpenReply(hello.Keys, vr); err == nil {
				t.Error("the reply opened under the other way's keys")
			}
			for _, r := range c.v.Refused {
				var err error
				switch r.Side {
				case "hello":
					_, _, err = k.OpenMachineHello(LinkHello{Kind: LinkKindMachine, Keys: unhex(t, r.Keys), MAC: unhex(t, r.MAC), Sealed: unhex(t, r.Sealed)})
				case "reply":
					_, err = k.OpenReply(unhex(t, r.Keys), LinkReply{MAC: unhex(t, r.MAC), Sealed: unhex(t, r.Sealed)})
				default:
					t.Errorf("%s: unknown side", r.ID)
					continue
				}
				if err == nil {
					t.Errorf("%s: accepted", r.ID)
				}
			}
			// Made here, so a reply that names an enrollment cannot be played to a machine that has one.
			ek, _ := MachineKeys{Pub: mk.Pub, MachineID: "m_1", KeyVersion: 1}.Encode()
			r, err := k.EnrolReply(ek, "b", want)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := k.OpenReply(ek, r); err == nil {
				t.Error("an enrollment opened for an enrolled machine")
			}
		})
	}
	for _, bad := range []string{"", "lem1_", v.Token[5:], v.Token + "A", "lem2_" + v.Token[5:], v.Token[:len(v.Token)-1]} {
		if _, err := ParseLinkToken(bad); err == nil {
			t.Errorf("token %q parsed", bad)
		}
	}
}

// The browser's name for itself is printed in a terminal. One that holds the secret can seal any
// bytes it likes; a name that could move the cursor or repaint a line is not taken.
func TestLinkReplyNameIsPlainText(t *testing.T) {
	k, err := NewLinkSecret([16]byte{1}, [16]byte{2})
	if err != nil {
		t.Fatal(err)
	}
	keys, err := MachineKeys{Pub: [32]byte(ed25519.NewKeyFromSeed(make([]byte, 32)).Public().(ed25519.PublicKey))}.Encode()
	if err != nil {
		t.Fatal(err)
	}
	enrol := LinkEnrol{MachineID: "m_1", KeyVersion: 1, Owner: "u_1", Tenant: "t_1"}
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
		// Sealed by hand: the sender's own check is not what the machine relies on.
		pt, err := json.Marshal(map[string]any{"name": name, "enrol": enrol})
		if err != nil {
			t.Fatal(err)
		}
		sealed, err := k.seal(linkInitiator, make([]byte, linkNonceLen), pt)
		if err != nil {
			t.Fatal(err)
		}
		in, err := k.OpenReply(keys, LinkReply{MAC: k.initiatorMAC(keys, sealed), Sealed: sealed})
		if (err == nil) != ok || (ok && (in.Name != name || in.Enrol != enrol)) {
			t.Errorf("%q opened as %+v: %v", name, in, err)
		}
		if _, err := k.EnrolReply(keys, name, enrol); (err == nil) != ok {
			t.Errorf("%q sent: %v", name, err)
		}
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
	for _, name := range []string{"", "box\u202etxt.exe", "a\u2066b\u2069", "zw\u200bj", "bom\ufeff", "c1\u0085", "nul\x00",
		"bad utf-8 \xff", strings.Repeat("a", MaxLinkName+1)} {
		if validLinkName(name) {
			t.Errorf("%q accepted", name)
		}
	}
	for _, name := range []string{"Büro-Rechner", "box", strings.Repeat("a", MaxLinkName)} {
		if !validLinkName(name) {
			t.Errorf("%q refused", name)
		}
	}
}

func TestLinkReplyNamesALock(t *testing.T) {
	k, err := NewLinkSecret([16]byte{1}, [16]byte{2})
	if err != nil {
		t.Fatal(err)
	}
	keys, err := MachineKeys{Pub: [32]byte(ed25519.NewKeyFromSeed(make([]byte, 32)).Public().(ed25519.PublicKey))}.Encode()
	if err != nil {
		t.Fatal(err)
	}
	want := LinkLock{ID: [32]byte{3}, Head: [32]byte{4}}
	r, err := k.EnrolReply(keys, "Firefox", LinkEnrol{MachineID: "m_1", KeyVersion: 1, Owner: "u_1", Tenant: "t_1", Lock: &want})
	if err != nil {
		t.Fatal(err)
	}
	if in, err := k.OpenReply(keys, r); err != nil || in.Enrol.Lock == nil || *in.Enrol.Lock != want {
		t.Errorf("%+v %v", in, err)
	}
	id := EncodeBase64URL(want.ID[:])
	for _, bad := range []string{`null`, `{}`, `{"lock_id":"` + id + `"}`, `{"lock_id":"` + id + `","head":"AA"}`,
		`{"lock_id":"` + id + `","head":"` + id + `","off":true}`, `"` + id + `"`} {
		pt := []byte(`{"name":"Firefox","enrol":{"machine_id":"m_1","key_version":1,"owner":"u_1","tenant":"t_1","lock":` + bad + `}}`)
		sealed, err := k.seal(linkInitiator, make([]byte, linkNonceLen), pt)
		if err != nil {
			t.Fatal(err)
		}
		if in, err := k.OpenReply(keys, LinkReply{MAC: k.initiatorMAC(keys, sealed), Sealed: sealed}); err == nil {
			t.Errorf("a lock of %s: %+v", bad, in.Enrol)
		}
	}
}
