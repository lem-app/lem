// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
)

// A sealed operation and its signed, sealed reply, from the standard library alone:
// internal/protocol and the dashboard must each reproduce the sealed bytes and the messages, and
// open, verify or refuse each case as it says.

type opCase struct {
	Note       string `json:"note"`
	KM         string `json:"km_hex"`
	CPOrigin   string `json:"cp_origin"`
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`
	Epoch      uint32 `json:"epoch"`
	ArgsInfo   string `json:"args_info_hex"`
	ReplyInfo  string `json:"reply_info_hex"`
	ArgsKey    string `json:"args_key_hex"`
	ReplyKey   string `json:"reply_key_hex"`

	Doc         string `json:"doc"`
	Nonce       string `json:"nonce_hex"`
	Request     string `json:"request_b64"`
	RequestHash string `json:"request_hash_hex"`

	DK         string `json:"dk_hex"`
	RosterSeq  uint32 `json:"roster_seq"`
	RosterHead string `json:"roster_head_hex"`
	Counter    uint64 `json:"ctr"`
	Message    string `json:"proof_message_hex"`
	Sig        string `json:"proof_sig_hex"`

	Reply        string `json:"reply"`
	ReplyNonce   string `json:"reply_nonce_hex"`
	Sealed       string `json:"sealed_b64"`
	ReplyMessage string `json:"reply_message_hex"`
	MachinePub   string `json:"machine_pub_hex"`
	ReplySig     string `json:"reply_sig_hex"`

	// Each changes one thing in the request or the reply; none opens or verifies.
	Refused []opRefuse `json:"refused"`
	// A browser's counters as the machine takes them, one after another from nothing taken.
	Counters []opCounterStep `json:"counters"`
}

type opRefuse struct {
	ID   string `json:"id"`
	Note string `json:"note"`
	// "request": open request_b64 with flip applied; "reply": open sealed_b64 for request; "sig":
	// verify reply_sig over sealed_b64 for request.
	Side string `json:"side"`
	// The byte of the sealed value to flip, or -1 for none.
	Flip    int    `json:"flip"`
	Request string `json:"request_b64,omitempty"`
	Sealed  string `json:"sealed_b64,omitempty"`
}

type opCounterStep struct {
	Take uint64 `json:"take"`
	OK   bool   `json:"ok"`
}

func opVectors(dev deviceKeyCase, head [32]byte) (*opCase, error) {
	km := seedOf("lem test vectors: machine secret")
	binding := cat(str16(cpOrigin), str16(machineID), u32(1), u32(1))
	argsInfo := cat(dTag("lem-op-args-v1"), binding)
	replyInfo := cat(dTag("lem-op-reply-v1"), binding)
	argsKey, err := hkdf.Key(sha256.New, km, nil, string(argsInfo), 32)
	if err != nil {
		return nil, err
	}
	replyKey, err := hkdf.Key(sha256.New, km, nil, string(replyInfo), 32)
	if err != nil {
		return nil, err
	}
	gcm := func(k []byte) (cipher.AEAD, error) {
		b, err := aes.NewCipher(k)
		if err != nil {
			return nil, err
		}
		return cipher.NewGCM(b)
	}
	pad := func(p []byte, size int) []byte {
		out := make([]byte, size)
		binary.BigEndian.PutUint32(out, uint32(len(p)))
		copy(out[4:], p)
		return out
	}
	seal := func(k, nonce, p, aad []byte) ([]byte, error) {
		a, err := gcm(k)
		if err != nil {
			return nil, err
		}
		return a.Seal(append([]byte(nil), nonce...), nonce, p, aad), nil
	}
	reqHash := func(r []byte) []byte { h := sha256.Sum256(cat(dTag("lem-op-request-v1"), r)); return h[:] }

	doc := `{"kind":"terminal.create","key":"op_01JDX5Q0Z8K3M4N5P6R7S8T9OP","target":{"kind":"machine","id":"` + machineID +
		`"},"not_after":1767225600000,"args":{"label":"build","cols":80,"rows":24,"cwd":"/home/lem/src"}}`
	nonce := seedOf("lem test vectors: op nonce")[:12]
	request, err := seal(argsKey, nonce, pad([]byte(doc), 8192), nil)
	if err != nil {
		return nil, err
	}
	rh := reqHash(request)
	const ctr = 7
	msg := cat(dTag("lem-op-device-v1"), binding, rh, dev.dk[:], u32(0), head[:], binary.BigEndian.AppendUint64(nil, ctr))
	sig, err := p1363(dev.priv, msg)
	if err != nil {
		return nil, err
	}

	reply := `{"key":"op_01JDX5Q0Z8K3M4N5P6R7S8T9OP","state":"succeeded","op_id":"op_01JDX5Q0Z8K3M4N5P6R7S8T9OQ","target":{"kind":"terminal","id":"` + termID + `"}}`
	rnonce := seedOf("lem test vectors: op reply nonce")[:12]
	sealed, err := seal(replyKey, rnonce, pad([]byte(reply), 32768), rh)
	if err != nil {
		return nil, err
	}
	sh := sha256.Sum256(sealed)
	rmsg := cat(dTag("lem-sealed-reply-v1"), binding, rh, dev.dk[:], binary.BigEndian.AppendUint64(nil, ctr), sh[:])
	rsig := ed25519.Sign(deviceKey.priv, rmsg)

	c := &opCase{
		Note: "keys: HKDF-SHA-256(km, no salt, info, 32), info = label ‖ 0x00 ‖ binding, binding = str16 cp_origin ‖ str16 machine_id ‖ u32 key_version ‖ u32 epoch. " +
			"A sealed value is nonce ‖ AES-256-GCM(u32 length ‖ plaintext ‖ zeros): 8192 bytes for a request (no associated data), " +
			"32768 for a reply (associated data: the request hash). request hash = SHA-256(\"lem-op-request-v1\" ‖ 0x00 ‖ request). " +
			"proof message = \"lem-op-device-v1\" ‖ 0x00 ‖ binding ‖ request hash ‖ dk ‖ u32 roster_seq ‖ roster head ‖ u64 ctr, signed by the device. " +
			"reply message = \"lem-sealed-reply-v1\" ‖ 0x00 ‖ binding ‖ request hash ‖ dk ‖ u64 ctr ‖ SHA-256(sealed), signed Ed25519 by the machine.",
		KM: hx(km), CPOrigin: cpOrigin, MachineID: machineID, KeyVersion: 1, Epoch: 1,
		ArgsInfo: hx(argsInfo), ReplyInfo: hx(replyInfo), ArgsKey: hx(argsKey), ReplyKey: hx(replyKey),
		Doc: doc, Nonce: hx(nonce), Request: b64(request), RequestHash: hx(rh),
		DK: hx(dev.dk[:]), RosterSeq: 0, RosterHead: hx(head[:]), Counter: ctr, Message: hx(msg), Sig: hx(sig),
		Reply: reply, ReplyNonce: hx(rnonce), Sealed: b64(sealed), ReplyMessage: hx(rmsg), MachinePub: deviceKey.Pub, ReplySig: hx(rsig),
	}

	// A request whose padding is not all zeros: it opens under the key, and is still refused.
	dirty := pad([]byte(doc), 8192)
	dirty[len(dirty)-1] = 1
	dirtyReq, err := seal(argsKey, nonce, dirty, nil)
	if err != nil {
		return nil, err
	}
	long := pad([]byte(doc), 8192)
	binary.BigEndian.PutUint32(long, 8189)
	longReq, err := seal(argsKey, nonce, long, nil)
	if err != nil {
		return nil, err
	}
	// The reply under the request key, and a request under the reply key: one key per direction.
	asReply, err := seal(argsKey, rnonce, pad([]byte(reply), 32768), rh)
	if err != nil {
		return nil, err
	}
	other := append([]byte(nil), request...)
	other[20] ^= 1
	c.Refused = []opRefuse{
		{ID: "request-bit", Side: "request", Note: "any changed byte", Flip: 100},
		{ID: "request-nonce-bit", Side: "request", Flip: 0},
		{ID: "request-dirty-padding", Side: "request", Note: "the bytes after the document are zero", Flip: -1, Request: b64(dirtyReq)},
		{ID: "request-length-past-the-end", Side: "request", Flip: -1, Request: b64(longReq)},
		{ID: "request-short", Side: "request", Note: "every request is one size", Flip: -1, Request: b64(request[:len(request)-1])},
		{ID: "reply-bit", Side: "reply", Flip: 200},
		{ID: "reply-for-another-request", Side: "reply", Note: "the request hash is the reply's associated data", Flip: -1, Request: b64(other)},
		{ID: "reply-under-the-request-key", Side: "reply", Flip: -1, Sealed: b64(asReply)},
		{ID: "reply-short", Side: "reply", Flip: -1, Sealed: b64(sealed[:len(sealed)-16])},
		{ID: "sig-over-another-reply", Side: "sig", Note: "the signature covers the reply's bytes", Flip: 300},
		{ID: "sig-for-another-request", Side: "sig", Note: "and the request it answers", Flip: -1, Request: b64(other)},
		{ID: "sig-for-another-counter", Side: "sig", Note: "and the proof that sent it: verify with ctr + 1", Flip: -1},
	}
	c.Counters = []opCounterStep{
		{0, false}, {1, true}, {1, false}, {3, true}, {2, true}, {2, false}, {70, true},
		{6, false}, {7, true}, {7, false}, {200, true}, {137, true}, {136, false}, {199, true}, {201, true},
	}
	return c, nil
}
