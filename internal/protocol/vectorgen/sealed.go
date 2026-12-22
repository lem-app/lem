// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"fmt"
)

// Built from the standard library alone: internal/protocol and the dashboard must each reproduce
// every message, and open, verify or refuse every case as it says.

type sealedFile struct {
	Comment string       `json:"$comment"`
	Link    linkCase     `json:"link"`
	Op      *opCase      `json:"operation"`
	Secret  *secretCase  `json:"secret"`
	Lock    *lockBoxCase `json:"lock"`
}

// Adding a machine: the line's token (made by a browser) and the shown link (made by the machine)
// carry the same two messages under keys of their own.
type linkCase struct {
	Comment  string `json:"note"`
	RID      string `json:"rid_hex"`
	Secret   string `json:"secret_hex"`
	Token    string `json:"token"`
	Hostname string `json:"hostname"`
	Name     string `json:"name"`
	// keys is E ‖ str16 "" ‖ u32 0: a machine not enrolled yet.
	Keys  string `json:"keys_hex"`
	Enrol string `json:"enrol"`
	// The line's token: keys from "lem-link-v1 mac" and "lem-link-v1 enc".
	Line linkWay `json:"line"`
	// The shown link: keys from "lem-link-v1 shown mac" and "lem-link-v1 shown enc".
	Shown linkWay `json:"shown"`
}

type linkWay struct {
	Link       string       `json:"link,omitempty"`
	KMac       string       `json:"k_mac_hex"`
	KEnc       string       `json:"k_enc_hex"`
	HelloNonce string       `json:"hello_nonce_hex"`
	HelloPlain string       `json:"hello_plaintext"`
	HelloSeal  string       `json:"hello_sealed_hex"`
	HelloMAC   string       `json:"hello_mac_hex"`
	ReplyNonce string       `json:"reply_nonce_hex"`
	ReplyPlain string       `json:"reply_plaintext"`
	ReplySeal  string       `json:"reply_sealed_hex"`
	ReplyMAC   string       `json:"reply_mac_hex"`
	Refused    []linkRefuse `json:"refused"`
}

type linkRefuse struct {
	ID     string `json:"id"`
	Note   string `json:"note"`
	Side   string `json:"side"`
	Keys   string `json:"keys_hex"`
	Sealed string `json:"sealed_hex"`
	MAC    string `json:"mac_hex"`
}

func sealedVectors() (*sealedFile, error) {
	f := &sealedFile{
		Comment: "Adding a machine (the link ceremony), a sealed operation and its signed reply, a machine's secret sealed to a one-time key, and what browser and machine tell each other about Lock. Messages must be reproduced byte for byte.",
	}
	rid, secret := seedOf("lem test vectors: link rid")[:16], seedOf("lem test vectors: link secret")[:16]
	const hostname = "build-box"
	const name = "Firefox on Linux"
	const enrol = `{"machine_id":"m_01JTESTMACHINE0000000000000","key_version":1,"owner":"u_01JTESTOWNER00000000000000","tenant":"t_01JTESTTENANT0000000000000"}`
	keys := cat(deviceKey.pub(), []byte{0, 0}, u32(0))
	line, err := linkWayVectors(rid, secret, keys, hostname, name, enrol, "lem-link-v1 mac", "lem-link-v1 enc", "line")
	if err != nil {
		return nil, err
	}
	shown, err := linkWayVectors(rid, secret, keys, hostname, name, enrol, "lem-link-v1 shown mac", "lem-link-v1 shown enc", "shown")
	if err != nil {
		return nil, err
	}
	shown.Link = "https://app.lem.test/add#k=" + b64(cat(rid, secret))
	// A message of one way under the other's keys opens nothing.
	shown.Refused = append(shown.Refused,
		linkRefuse{ID: "hello-under-line-keys", Side: "hello", Note: "made with the keys of a token, not of a shown link", Keys: hx(keys),
			Sealed: line.HelloSeal, MAC: line.HelloMAC},
		linkRefuse{ID: "reply-under-line-keys", Side: "reply", Note: "made with the keys of a token, not of a shown link", Keys: hx(keys),
			Sealed: line.ReplySeal, MAC: line.ReplyMAC})
	f.Link = linkCase{
		Comment: "k_mac and k_enc are HKDF-SHA-256(secret, salt rid, info). A sealed value is nonce ‖ AES-256-GCM ciphertext and tag, the associated data the sender's label ‖ rid. " +
			"hello MAC = HMAC-SHA-256(k_mac, \"lem-link-v1 responder\" ‖ rid ‖ str16 \"machine\" ‖ keys ‖ SHA-256(sealed)); " +
			"reply MAC = HMAC-SHA-256(k_mac, \"lem-link-v1 initiator\" ‖ rid ‖ keys ‖ SHA-256(sealed)).",
		RID: hx(rid), Secret: hx(secret), Token: "lem1_" + b64(cat(rid, secret)), Hostname: hostname, Name: name, Keys: hx(keys), Enrol: enrol,
		Line: line, Shown: shown,
	}
	if f.Op, err = opVectors(); err != nil {
		return nil, err
	}
	if f.Secret, err = secretVectors(); err != nil {
		return nil, err
	}
	if f.Lock, err = lockBoxVectors(); err != nil {
		return nil, err
	}
	return f, nil
}

func linkWayVectors(rid, secret, keys []byte, hostname, name, enrol, macInfo, encInfo, label string) (linkWay, error) {
	kMac, err := hkdf.Key(sha256.New, secret, rid, macInfo, 32)
	if err != nil {
		return linkWay{}, err
	}
	kEnc, err := hkdf.Key(sha256.New, secret, rid, encInfo, 32)
	if err != nil {
		return linkWay{}, err
	}
	seal := func(role string, nonce, pt []byte) ([]byte, error) {
		block, err := aes.NewCipher(kEnc)
		if err != nil {
			return nil, err
		}
		a, err := cipher.NewGCM(block)
		if err != nil {
			return nil, err
		}
		return a.Seal(append([]byte(nil), nonce...), nonce, pt, cat([]byte(role), rid)), nil
	}
	mac := func(parts ...[]byte) []byte {
		h := hmac.New(sha256.New, kMac)
		h.Write(cat(parts...))
		return h.Sum(nil)
	}
	sum := func(b []byte) []byte { h := sha256.Sum256(b); return h[:] }

	nonceR := seedOf("lem test vectors: " + label + " link nonce responder")[:12]
	ptR := []byte(`{"hostname":"` + hostname + `"}`)
	sealedR, err := seal("lem-link-v1 responder", nonceR, ptR)
	if err != nil {
		return linkWay{}, err
	}
	macR := mac([]byte("lem-link-v1 responder"), rid, str16("machine"), keys, sum(sealedR))

	nonceI := seedOf("lem test vectors: " + label + " link nonce initiator")[:12]
	reply := func(pt []byte) ([]byte, []byte, error) {
		sealed, err := seal("lem-link-v1 initiator", nonceI, pt)
		if err != nil {
			return nil, nil, err
		}
		return sealed, mac([]byte("lem-link-v1 initiator"), rid, keys, sum(sealed)), nil
	}
	ptI := []byte(fmt.Sprintf(`{"name":%q,"enrol":%s}`, name, enrol))
	sealedI, macI, err := reply(ptI)
	if err != nil {
		return linkWay{}, err
	}
	sealedNone, macNone, err := reply([]byte(fmt.Sprintf(`{"name":%q}`, name)))
	if err != nil {
		return linkWay{}, err
	}
	sealedBad, macBad, err := reply([]byte(fmt.Sprintf(`{"name":%q,"enrol":{"machine_id":"m_x","key_version":0,"owner":"u_x","tenant":"t_x"}}`, name)))
	if err != nil {
		return linkWay{}, err
	}
	sealedExtra, macExtra, err := reply([]byte(fmt.Sprintf(`{"name":%q,"enrol":%s,"extra":[]}`, name, enrol)))
	if err != nil {
		return linkWay{}, err
	}
	reflected, err := seal("lem-link-v1 responder", nonceI, ptI)
	if err != nil {
		return linkWay{}, err
	}
	// A relay that swaps in its own machine key, or answers for a machine already enrolled, has no
	// MAC for it.
	swapped := cat(otherKey.pub(), []byte{0, 0}, u32(0))
	enrolled := cat(deviceKey.pub(), str16(machineID), u32(1))
	flipped := append([]byte(nil), sealedR...)
	flipped[len(flipped)-1] ^= 1
	return linkWay{
		KMac: hx(kMac), KEnc: hx(kEnc),
		HelloNonce: hx(nonceR), HelloPlain: string(ptR), HelloSeal: hx(sealedR), HelloMAC: hx(macR),
		ReplyNonce: hx(nonceI), ReplyPlain: string(ptI), ReplySeal: hx(sealedI), ReplyMAC: hx(macI),
		Refused: []linkRefuse{
			{ID: "hello-key-swapped", Side: "hello", Note: "the relay's own machine key under the machine's MAC", Keys: hx(swapped), Sealed: hx(sealedR), MAC: hx(macR)},
			{ID: "hello-name-swapped", Side: "hello", Note: "a sealed value the MAC does not cover", Keys: hx(keys), Sealed: hx(flipped), MAC: hx(macR)},
			{ID: "reply-for-other-keys", Side: "reply", Note: "a reply is bound to the hello it answers: the machine checks it against the keys it sent, here the relay's", Keys: hx(swapped), Sealed: hx(sealedI), MAC: hx(macI)},
			{ID: "reply-to-an-enrolled-machine", Side: "reply", Note: "only a machine not enrolled yet takes a reply", Keys: hx(enrolled), Sealed: hx(sealedI),
				MAC: hx(mac([]byte("lem-link-v1 initiator"), rid, enrolled, sum(sealedI)))},
			{ID: "reply-wrong-direction", Side: "reply", Note: "sealed as a machine's message", Keys: hx(keys), Sealed: hx(reflected),
				MAC: hx(mac([]byte("lem-link-v1 initiator"), rid, keys, sum(reflected)))},
			{ID: "reply-without-enrol", Side: "reply", Note: "a machine being added is always told what to enrol as", Keys: hx(keys), Sealed: hx(sealedNone), MAC: hx(macNone)},
			{ID: "reply-enrol-key-version-0", Side: "reply", Note: "an enrollment names key version 1 or more", Keys: hx(keys), Sealed: hx(sealedBad), MAC: hx(macBad)},
			{ID: "reply-unknown-member", Side: "reply", Note: "only name and enrol", Keys: hx(keys), Sealed: hx(sealedExtra), MAC: hx(macExtra)},
		},
	}, nil
}
