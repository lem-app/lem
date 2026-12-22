// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/sha256"
)

// What a browser and a machine tell each other about Lock, sealed: from the standard library alone,
// so that internal/protocol and the dashboard must each open every box and rebuild the report's
// message.

type lockBoxCase struct {
	Note       string `json:"note"`
	CPOrigin   string `json:"cp_origin"`
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`

	// To the machine's lock key.
	LockD   string    `json:"lock_key_d_hex"`
	LockKey string    `json:"lock_key_hex"`
	Shown   sealedBox `json:"shown"`
	Take    sealedBox `json:"take"`

	// To the one-time key at the start of the request.
	AskD          string    `json:"epk_d_hex"`
	From          uint32    `json:"from"`
	Request       string    `json:"request_hex"`
	RequestHash   string    `json:"rqh_hex"`
	Report        sealedBox `json:"report"`
	ReportMessage string    `json:"report_message_hex"`
	MachinePub    string    `json:"machine_pub_hex"`
	ReportSig     string    `json:"report_sig_hex"`
}

type sealedBox struct {
	Plain  string `json:"plain_hex"`
	Sealed string `json:"sealed_hex"`
}

func lockBoxVectors() (*lockBoxCase, error) {
	binding := cat(str16(cpOrigin), str16(machineID), u32(1))
	keyOf := func(s string) (*ecdh.PrivateKey, error) {
		return ecdh.P256().NewPrivateKey(seedOf("lem test vectors: " + s))
	}
	raw := map[string][]byte{}
	seal := func(name, info string, to *ecdh.PublicKey, plain []byte) (sealedBox, error) {
		one, err := keyOf(name + " one-time key")
		if err != nil {
			return sealedBox{}, err
		}
		shared, err := one.ECDH(to)
		if err != nil {
			return sealedBox{}, err
		}
		pub := one.PublicKey().Bytes()
		key, err := hkdf.Key(sha256.New, shared, nil, string(cat(dTag(info), binding, to.Bytes(), pub)), 32)
		if err != nil {
			return sealedBox{}, err
		}
		a, err := gcmOf(key)
		if err != nil {
			return sealedBox{}, err
		}
		nonce := seedOf("lem test vectors: " + name + " nonce")[:12]
		raw[name] = a.Seal(cat(pub, nonce), nonce, plain, nil)
		return sealedBox{Plain: hx(plain), Sealed: hx(raw[name])}, nil
	}

	lockKey, err := keyOf("lock key")
	if err != nil {
		return nil, err
	}
	ask, err := keyOf("lock request key")
	if err != nil {
		return nil, err
	}
	shown, err := seal("lock shown", "lem-lock-shown-v1", lockKey.PublicKey(), []byte("\x01 what a browser shows"))
	if err != nil {
		return nil, err
	}
	take, err := seal("lock take", "lem-lock-take-v1", lockKey.PublicKey(), []byte(`{"head":"","changes":[]}`))
	if err != nil {
		return nil, err
	}
	report, err := seal("lock report", "lem-lock-answer-v1", ask.PublicKey(), []byte(`{"state":"off","key":""}`))
	if err != nil {
		return nil, err
	}
	const from = 7
	request := cat(ask.PublicKey().Bytes(), u32(from), []byte("a sealed take"))
	rqh := sha256.Sum256(cat(dTag("lem-lock-request-v1"), request))
	rh, sh := sha256.Sum256(request), sha256.Sum256(raw["lock report"])
	msg := cat(dTag("lem-lock-report-v1"), binding, rh[:], sh[:])
	return &lockBoxCase{
		Note: "a box = one-time public key ‖ nonce ‖ AES-256-GCM(plain), no associated data, under HKDF-SHA-256(ECDH, no salt, tag ‖ 0x00 ‖ binding ‖ the key it is for ‖ one-time key, 32); " +
			"tags: lem-lock-shown-v1, lem-lock-take-v1, lem-lock-answer-v1. request = the browser's one-time key ‖ u32 from ‖ sealed take; rqh = SHA-256(\"lem-lock-request-v1\" ‖ 0x00 ‖ request). " +
			"report message = \"lem-lock-report-v1\" ‖ 0x00 ‖ binding ‖ SHA-256(request) ‖ SHA-256(sealed report), signed Ed25519 by the machine.",
		CPOrigin: cpOrigin, MachineID: machineID, KeyVersion: 1,
		LockD: hx(lockKey.Bytes()), LockKey: hx(lockKey.PublicKey().Bytes()), Shown: shown, Take: take,
		AskD: hx(ask.Bytes()), From: from, Request: hx(request), RequestHash: hx(rqh[:]), Report: report,
		ReportMessage: hx(msg), MachinePub: deviceKey.Pub, ReportSig: hx(ed25519.Sign(deviceKey.priv, msg)),
	}, nil
}
