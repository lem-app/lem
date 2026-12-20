// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
)

// The names owners give their terminals and apps are theirs: the engine seals each under a key of
// the machine's own, and only the engine and the owner's browsers hold it. The control plane stores
// and relays the sealed bytes, and cannot read or change them. A compromised control plane still
// signs permits, so it could ask for the key as the owner would; this keeps a passive one out.

const (
	LabelsKeyLen  = 32
	LabelsKeyInfo = "lem-labels-key-v1"
	// Every name seals to the same size, so its length tells nothing of the label's.
	NamePadLen    = 64
	SealedNameLen = labelsNonceLen + NamePadLen + labelsTagLen
	// Sealed arguments pad to a multiple of this, so a label's length hides inside it.
	ArgsPadBlock = 256
	// The largest padded arguments: a 4096-byte path and a 64-byte label, every byte escaped.
	MaxArgsPadded = 33 * ArgsPadBlock

	labelsNonceLen = 12
	labelsTagLen   = 16
	nameAD         = "lem-labels-v1 name"
	argsAD         = "lem-labels-v1 args"
)

var ErrLabelsSealed = errors.New("labels: the sealed value does not open")

func labelsAEAD(key []byte) (cipher.AEAD, error) {
	if len(key) != LabelsKeyLen {
		return nil, errors.New("labels: the key is not 32 bytes")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// The resource ID is bound in, so a name moved onto another resource does not open.
func nameData(resourceID string) []byte { return []byte(nameAD + "\x00" + resourceID) }

// Kind, target and key are bound in, so arguments moved to another operation do not open.
func argsData(kind, targetID, opKey string) []byte {
	return []byte(argsAD + "\x00" + kind + "\x00" + targetID + "\x00" + opKey)
}

func seal(key, plaintext, ad []byte) ([]byte, error) {
	aead, err := labelsAEAD(key)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, labelsNonceLen, labelsNonceLen+len(plaintext)+labelsTagLen)
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return aead.Seal(nonce, nonce, plaintext, ad), nil
}

func open(key, sealed, ad []byte) ([]byte, error) {
	aead, err := labelsAEAD(key)
	if err != nil {
		return nil, err
	}
	if len(sealed) < labelsNonceLen+labelsTagLen {
		return nil, ErrLabelsSealed
	}
	pt, err := aead.Open(nil, sealed[:labelsNonceLen], sealed[labelsNonceLen:], ad)
	if err != nil {
		return nil, ErrLabelsSealed
	}
	return pt, nil
}

// A label never holds a NUL (the label format refuses control characters), so zeros pad it.
func SealName(key []byte, resourceID, label string) (string, error) {
	if label == "" || len(label) > NamePadLen || bytes.IndexByte([]byte(label), 0) >= 0 {
		return "", errors.New("labels: not a label")
	}
	pt := make([]byte, NamePadLen)
	copy(pt, label)
	b, err := seal(key, pt, nameData(resourceID))
	if err != nil {
		return "", err
	}
	return EncodeBase64URL(b), nil
}

func OpenName(key []byte, resourceID, sealed string) (string, error) {
	b, err := decodeBase64URLN(sealed, SealedNameLen)
	if err != nil {
		return "", ErrLabelsSealed
	}
	pt, err := open(key, b, nameData(resourceID))
	if err != nil {
		return "", err
	}
	label := bytes.TrimRight(pt, "\x00")
	if len(label) == 0 {
		return "", ErrLabelsSealed
	}
	return string(label), nil
}

// plaintext is the arguments' JSON object, which never holds a raw NUL.
func SealArgs(key []byte, kind, targetID, opKey string, plaintext []byte) (string, error) {
	n := (len(plaintext) + ArgsPadBlock - 1) / ArgsPadBlock * ArgsPadBlock
	if len(plaintext) == 0 || n > MaxArgsPadded || bytes.IndexByte(plaintext, 0) >= 0 {
		return "", errors.New("labels: arguments too large or not text")
	}
	pt := make([]byte, n)
	copy(pt, plaintext)
	b, err := seal(key, pt, argsData(kind, targetID, opKey))
	if err != nil {
		return "", err
	}
	return EncodeBase64URL(b), nil
}

// The padding is checked too, so nothing travels after the object unseen.
func OpenArgs(key []byte, kind, targetID, opKey, sealed string) ([]byte, error) {
	b, err := DecodeBase64URL(sealed)
	if err != nil || len(b) > labelsNonceLen+MaxArgsPadded+labelsTagLen {
		return nil, ErrLabelsSealed
	}
	pt, err := open(key, b, argsData(kind, targetID, opKey))
	if err != nil {
		return nil, err
	}
	if len(pt) == 0 || len(pt)%ArgsPadBlock != 0 {
		return nil, ErrLabelsSealed
	}
	obj := bytes.TrimRight(pt, "\x00")
	if len(obj) == 0 || bytes.IndexByte(obj, 0) >= 0 {
		return nil, ErrLabelsSealed
	}
	return obj, nil
}

// The labels key goes to the owner's browser as app.discover's answer does, under its own info,
// so neither answer opens as the other.
func SealLabelsKey(replyKey []byte, opKey string, key []byte) ([]byte, error) {
	if len(key) != LabelsKeyLen {
		return nil, errors.New("labels: the key is not 32 bytes")
	}
	return sealReply(LabelsKeyInfo, replyKey, opKey, key)
}

// For the vectors only. Never reuse e.
func SealLabelsKeyWith(e *ecdh.PrivateKey, replyKey []byte, opKey string, key []byte) ([]byte, error) {
	return sealReplyWith(LabelsKeyInfo, e, replyKey, opKey, key)
}

func OpenLabelsKey(priv *ecdh.PrivateKey, opKey string, sealed []byte) ([]byte, error) {
	k, err := openReply(LabelsKeyInfo, priv, opKey, sealed)
	if err != nil {
		return nil, err
	}
	if len(k) != LabelsKeyLen {
		return nil, errors.New("labels: the key is not 32 bytes")
	}
	return k, nil
}
