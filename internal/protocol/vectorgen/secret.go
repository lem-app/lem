// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
)

// A browser's request for its machine's secret and the machine's answer, from the standard
// library alone: internal/protocol and the dashboard must each reproduce the messages, open the
// sealed secret with the browser's one-time key, and refuse each case as it says.

type secretCase struct {
	Note       string `json:"note"`
	KM         string `json:"km_hex"`
	Epoch      uint32 `json:"epoch"`
	CPOrigin   string `json:"cp_origin"`
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`

	// The browser's one-time key: its scalar and uncompressed public key.
	EphemeralD   string `json:"epk_d_hex"`
	EPK          string `json:"epk_hex"`
	RequestHash  string `json:"rqh_hex"`
	DK           string `json:"dk_hex"`
	RosterSeq    uint32 `json:"roster_seq"`
	RosterHead   string `json:"roster_head_hex"`
	Counter      uint64 `json:"ctr"`
	ProofMessage string `json:"proof_message_hex"`
	ProofSig     string `json:"proof_sig_hex"`

	// The machine's one-time key, the key both derive, and the answer.
	MachineD     string `json:"machine_epk_d_hex"`
	MachineEPK   string `json:"machine_epk_hex"`
	Info         string `json:"info_hex"`
	Key          string `json:"key_hex"`
	Nonce        string `json:"nonce_hex"`
	Sealed       string `json:"sealed_b64"`
	ReplyMessage string `json:"reply_message_hex"`
	MachinePub   string `json:"machine_pub_hex"`
	ReplySig     string `json:"reply_sig_hex"`

	Refused []secretRefuse `json:"refused"`

	// A request whose counter was below the machine's window: the machine's count, and its
	// signature over "lem-secret-behind-v1" ‖ 0x00 ‖ binding ‖ epk ‖ dk ‖ u64 ctr ‖ u64 ctr_max.
	BehindMax     uint64 `json:"behind_ctr_max"`
	BehindMessage string `json:"behind_message_hex"`
	BehindSig     string `json:"behind_sig_hex"`
}

type secretRefuse struct {
	ID   string `json:"id"`
	Note string `json:"note"`
	// Open sealed_b64 (or this one) with epoch (or this one) and verify reply_sig over the
	// message rebuilt with them: neither may succeed.
	Sealed string `json:"sealed_b64,omitempty"`
	Epoch  uint32 `json:"epoch,omitempty"`
	Flip   int    `json:"flip"`
}

func secretVectors(dev deviceKeyCase, head [32]byte) (*secretCase, error) {
	km := seedOf("lem test vectors: machine secret")
	const epoch = 3
	binding := cat(str16(cpOrigin), str16(machineID), u32(1))

	browser, err := ecdh.P256().NewPrivateKey(seedOf("lem test vectors: secret browser key"))
	if err != nil {
		return nil, err
	}
	epk := browser.PublicKey().Bytes()
	rqh := sha256.Sum256(cat(dTag("lem-secret-request-v1"), epk))
	const ctr = 9
	pmsg := cat(dTag("lem-secret-request-v1"), binding, epk, dev.dk[:], u32(0), head[:], binary.BigEndian.AppendUint64(nil, ctr))
	psig, err := p1363(dev.priv, pmsg)
	if err != nil {
		return nil, err
	}

	machine, err := ecdh.P256().NewPrivateKey(seedOf("lem test vectors: secret machine key"))
	if err != nil {
		return nil, err
	}
	mepk := machine.PublicKey().Bytes()
	shared, err := machine.ECDH(browser.PublicKey())
	if err != nil {
		return nil, err
	}
	info := cat(dTag("lem-secret-v1"), binding, epk, mepk)
	key, err := hkdf.Key(sha256.New, shared, nil, string(info), 32)
	if err != nil {
		return nil, err
	}
	nonce := seedOf("lem test vectors: secret nonce")[:12]
	sealWith := func(ad []byte) ([]byte, error) {
		a, err := gcmOf(key)
		if err != nil {
			return nil, err
		}
		return a.Seal(cat(mepk, nonce), nonce, km, ad), nil
	}
	sealed, err := sealWith(u32(epoch))
	if err != nil {
		return nil, err
	}
	replyMsg := func(e uint32, s []byte) []byte {
		sh := sha256.Sum256(s)
		return cat(dTag("lem-secret-reply-v1"), binding, u32(e), epk, dev.dk[:], binary.BigEndian.AppendUint64(nil, ctr), sh[:])
	}
	rmsg := replyMsg(epoch, sealed)
	rsig := ed25519.Sign(deviceKey.priv, rmsg)

	const behind = 900
	bmsg := cat(dTag("lem-secret-behind-v1"), binding, epk, dev.dk[:], binary.BigEndian.AppendUint64(nil, ctr), binary.BigEndian.AppendUint64(nil, behind))
	bsig := ed25519.Sign(deviceKey.priv, bmsg)

	asOlder, err := sealWith(u32(epoch - 1))
	if err != nil {
		return nil, err
	}
	return &secretCase{
		Note: "rqh = SHA-256(\"lem-secret-request-v1\" ‖ 0x00 ‖ epk); proof message = \"lem-secret-request-v1\" ‖ 0x00 ‖ binding ‖ epk ‖ dk ‖ u32 roster_seq ‖ roster head ‖ u64 ctr, " +
			"binding = str16 cp_origin ‖ str16 machine_id ‖ u32 key_version. key = HKDF-SHA-256(ECDH(browser, machine one-time), no salt, \"lem-secret-v1\" ‖ 0x00 ‖ binding ‖ epk ‖ machine_epk, 32). " +
			"sealed = machine_epk ‖ nonce ‖ AES-256-GCM(km), associated data u32 epoch. reply message = \"lem-secret-reply-v1\" ‖ 0x00 ‖ binding ‖ u32 epoch ‖ epk ‖ dk ‖ u64 ctr ‖ SHA-256(sealed), signed Ed25519 by the machine.",
		KM: hx(km), Epoch: epoch, CPOrigin: cpOrigin, MachineID: machineID, KeyVersion: 1,
		EphemeralD: hx(browser.Bytes()), EPK: hx(epk), RequestHash: hx(rqh[:]), DK: hx(dev.dk[:]), RosterSeq: 0, RosterHead: hx(head[:]),
		Counter: ctr, ProofMessage: hx(pmsg), ProofSig: hx(psig),
		MachineD: hx(machine.Bytes()), MachineEPK: hx(mepk), Info: hx(info), Key: hx(key), Nonce: hx(nonce), Sealed: b64(sealed),
		ReplyMessage: hx(rmsg), MachinePub: deviceKey.Pub, ReplySig: hx(rsig),
		BehindMax: behind, BehindMessage: hx(bmsg), BehindSig: hx(bsig),
		Refused: []secretRefuse{
			{ID: "sealed-bit", Note: "any changed byte of the ciphertext", Flip: 100},
			{ID: "machine-key-bit", Note: "the machine's one-time key is in the derivation", Flip: 10},
			{ID: "older-epoch", Note: "an epoch the relay rolled back: the signature and the associated data both cover it", Sealed: b64(asOlder), Epoch: epoch - 1, Flip: -1},
		},
	}, nil
}

func gcmOf(k []byte) (cipher.AEAD, error) {
	b, err := aes.NewCipher(k)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(b)
}
