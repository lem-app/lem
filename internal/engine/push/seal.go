// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package push

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

// Every message is this long before it is encrypted, so that its size tells the push service
// nothing of which of the fixed texts it carries.
const PlainSize = 512

// One record: the service takes 4096 bytes, and a message here is far below it.
const recordSize = 4096

var b64 = base64.RawURLEncoding

// Encrypt seals plain to a browser's subscription as RFC 8291 has it (aes128gcm, one record).
// Only that browser can read it: the push service passes on bytes it has no key for.
func Encrypt(random io.Reader, p256dh, auth, plain []byte) ([]byte, error) {
	if len(plain) > PlainSize || len(auth) != 16 {
		return nil, errors.New("push: message or secret of the wrong size")
	}
	ua, err := ecdh.P256().NewPublicKey(p256dh)
	if err != nil {
		return nil, fmt.Errorf("push: the browser's key: %w", err)
	}
	as, err := ecdh.P256().GenerateKey(random)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, 16)
	if _, err := io.ReadFull(random, salt); err != nil {
		return nil, err
	}
	return seal(as, salt, ua, auth, plain, PlainSize)
}

// size is what plain is padded to.
func seal(as *ecdh.PrivateKey, salt []byte, ua *ecdh.PublicKey, auth, plain []byte, size int) ([]byte, error) {
	shared, err := as.ECDH(ua)
	if err != nil {
		return nil, err
	}
	asPub := as.PublicKey().Bytes()
	info := append(append([]byte("WebPush: info\x00"), ua.Bytes()...), asPub...)
	ikm, err := hkdf.Key(sha256.New, shared, auth, string(info), 32)
	if err != nil {
		return nil, err
	}
	cek, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	// 0x02 ends the last record; what follows it is padding.
	record := make([]byte, size+1)
	copy(record, plain)
	record[len(plain)] = 2
	out := make([]byte, 0, 16+4+1+len(asPub)+len(record)+gcm.Overhead())
	out = append(out, salt...)
	out = binary.BigEndian.AppendUint32(out, recordSize)
	out = append(out, byte(len(asPub)))
	out = append(out, asPub...)
	return gcm.Seal(out, nonce, record, nil), nil
}
