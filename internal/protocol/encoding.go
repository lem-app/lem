// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package protocol

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// ADR-0002 §5 primitives:
//
//	D(s)     = ASCII(s) || 0x00
//	str16(s) = u16be(len) || ASCII(s), s matching ^[\x21-\x7e]{1,255}$
//	F32(x)   = exactly 32 bytes
//	fp(x)    = 0x01 (sha-256) || F32(x)
//	u32be    = fixed 4 bytes

// FieldError reports which input of an encoder or parser was refused.
type FieldError struct {
	Field  string
	Reason string
}

func (e *FieldError) Error() string { return "protocol: " + e.Field + ": " + e.Reason }

func fieldErr(field, format string, args ...any) error {
	return &FieldError{Field: field, Reason: fmt.Sprintf(format, args...)}
}

// fpAlgSHA256 is the fp() algorithm byte for sha-256, the only one defined.
const fpAlgSHA256 = 0x01

// validStr16 reports whether s may be encoded with str16: 1 to 255 bytes,
// each in 0x21..0x7e (printable ASCII, no space).
func validStr16(s string) bool {
	if len(s) < 1 || len(s) > 255 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x21 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

func appendDomain(dst []byte, tag string) []byte {
	dst = append(dst, tag...)
	return append(dst, 0x00)
}

func appendStr16(dst []byte, field, s string) ([]byte, error) {
	if !validStr16(s) {
		return nil, fieldErr(field, "must match ^[\\x21-\\x7e]{1,255}$")
	}
	dst = binary.BigEndian.AppendUint16(dst, uint16(len(s)))
	return append(dst, s...), nil
}

func appendU32(dst []byte, v uint32) []byte { return binary.BigEndian.AppendUint32(dst, v) }

func appendFP(dst []byte, fp Fingerprint) []byte {
	dst = append(dst, fpAlgSHA256)
	return append(dst, fp[:]...)
}

// strictB64 decodes unpadded base64url and refuses non-zero trailing bits.
var strictB64 = base64.RawURLEncoding.Strict()

// ErrBase64 is returned for any input that is not strict unpadded base64url.
var ErrBase64 = errors.New("protocol: not strict unpadded base64url")

// DecodeBase64URL decodes s as base64url without padding (ADR-0002 §5).
// It refuses padding, any character outside A-Z a-z 0-9 - _, an impossible
// length and non-zero trailing bits.
//
// The explicit alphabet scan matters: encoding/base64 silently skips CR and
// LF even in Strict mode, so without it "AA\nAA" would decode.
func DecodeBase64URL(s string) ([]byte, error) {
	for i := 0; i < len(s); i++ {
		if !isB64URLChar(s[i]) {
			return nil, ErrBase64
		}
	}
	b, err := strictB64.DecodeString(s)
	if err != nil {
		return nil, ErrBase64
	}
	return b, nil
}

// decodeBase64URLN decodes s and requires exactly n bytes.
func decodeBase64URLN(s string, n int) ([]byte, error) {
	b, err := DecodeBase64URL(s)
	if err != nil {
		return nil, err
	}
	if len(b) != n {
		return nil, fmt.Errorf("protocol: base64url value is %d bytes, want %d", len(b), n)
	}
	return b, nil
}

// EncodeBase64URL encodes b as base64url without padding.
func EncodeBase64URL(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func isB64URLChar(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
}

// originRE is the ASCII serialization of an https origin: lower-case
// scheme and host, an optional explicit non-default port, nothing after.
// A host is a dotted name of LDH labels of at most 63 characters (which
// also covers dotted IPv4). IPv6 literals are not accepted: a grammar Go
// and the browser could apply identically would be loose, and a CP origin
// has no need for one.
var originRE = regexp.MustCompile(
	`^https://` +
		`[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*` +
		`(?::(?:[1-9][0-9]{0,4}))?$`)

// ValidateOrigin checks that s is a control-plane origin as ADR-0002 §5
// requires it in signed messages: the ASCII origin serialization with no
// trailing slash. Only https is accepted (§7.1 requires TLS to the CP), the
// scheme and host must already be lower case, and an explicit :443 is
// refused because the serialization omits the default port.
func ValidateOrigin(s string) error {
	if !validStr16(s) || !originRE.MatchString(s) {
		return fieldErr("cp_origin", "not a serialized https origin")
	}
	if i := lastColonPort(s); i >= 0 {
		port := 0
		for _, c := range s[i+1:] {
			port = port*10 + int(c-'0')
		}
		if port > 65535 || port == 443 {
			return fieldErr("cp_origin", "port out of range or default")
		}
	}
	return nil
}

// lastColonPort returns the index of the colon that introduces the port,
// or -1 when there is no port.
func lastColonPort(s string) int {
	if i := strings.LastIndexByte(s, ':'); i >= len("https://") {
		return i
	}
	return -1
}
