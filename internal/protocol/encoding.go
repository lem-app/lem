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

type FieldError struct {
	Field  string
	Reason string
}

func (e *FieldError) Error() string { return "protocol: " + e.Field + ": " + e.Reason }

func fieldErr(field, format string, args ...any) error {
	return &FieldError{Field: field, Reason: fmt.Sprintf(format, args...)}
}

const fpAlgSHA256 = 0x01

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

var strictB64 = base64.RawURLEncoding.Strict()

var ErrBase64 = errors.New("protocol: not strict unpadded base64url")

// The explicit alphabet scan matters: encoding/base64 skips CR and LF even in
// Strict mode, so "AA\nAA" would decode.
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

func EncodeBase64URL(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func isB64URLChar(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
}

// No IPv6 literals: a grammar Go and the browser could apply identically
// would be loose.
var originRE = regexp.MustCompile(
	`^https://` +
		`[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*` +
		`(?::(?:[1-9][0-9]{0,4}))?$`)

// An explicit :443 is refused: the serialization omits the default port.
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

func lastColonPort(s string) int {
	if i := strings.LastIndexByte(s, ':'); i >= len("https://") {
		return i
	}
	return -1
}
