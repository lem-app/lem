// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"bytes"
	"encoding/binary"
	"regexp"
	"strings"

	"github.com/lem-app/lem/internal/protocol"
)

// Limits on every input, checked before the input is parsed, hashed or verified.
const (
	maxStatement  = 16 << 10
	maxClientData = 4 << 10
	maxAuthData   = 1 << 10
	maxSignature  = 512

	// WebAuthn's own bounds on a credential ID.
	minCredentialID = 16
	maxCredentialID = 1023

	// The longest whose own https origin is still within 255 characters.
	maxRPID = 247

	// So every number survives a JavaScript one.
	maxSafe = 1<<53 - 1
)

// Writes what has been checked: every length fits its prefix.
type writer struct{ b []byte }

func (w *writer) tag(domain string) { w.b = append(append(w.b, domain...), 0) }
func (w *writer) u8(v int)          { w.b = append(w.b, byte(v)) }
func (w *writer) u32(v uint32)      { w.b = binary.BigEndian.AppendUint32(w.b, v) }
func (w *writer) u64(v uint64)      { w.b = binary.BigEndian.AppendUint64(w.b, v) }
func (w *writer) flag(v bool) {
	if v {
		w.u8(1)
	} else {
		w.u8(0)
	}
}
func (w *writer) fixed(v [32]byte) { w.b = append(w.b, v[:]...) }

func (w *writer) bytes(v []byte) {
	w.b = append(binary.BigEndian.AppendUint16(w.b, uint16(len(v))), v...)
}

// Reads the shape alone; whoever decodes checks the values. The first failure sticks, and what is
// read after it is zeros.
type reader struct {
	b   []byte
	err error
}

func (r *reader) fail(why Refusal) {
	if r.err == nil {
		r.err = why
	}
	r.b = nil
}

func (r *reader) take(n int) []byte {
	if r.err != nil || len(r.b) < n {
		r.fail(ErrEncoding)
		return make([]byte, min(n, 8))
	}
	v := r.b[:n]
	r.b = r.b[n:]
	return v
}

func (r *reader) tag(domain string) {
	if r.err != nil {
		return
	}
	rest, ok := bytes.CutPrefix(r.b, append([]byte(domain), 0))
	if !ok {
		r.fail(ErrKind)
		return
	}
	r.b = rest
}

// Whether it is the second of an encoding's two versions.
func (r *reader) version(v tags) bool {
	second := hasTag(r.b, v.v2)
	if second {
		r.tag(v.v2)
	} else {
		r.tag(v.v1)
	}
	return second
}

func (r *reader) u8() int     { return int(r.take(1)[0]) }
func (r *reader) u32() uint32 { return binary.BigEndian.Uint32(r.take(4)) }
func (r *reader) u64() uint64 { return binary.BigEndian.Uint64(r.take(8)) }

// 0 or 1, and nothing else.
func (r *reader) flag() bool {
	v := r.u8()
	if v > 1 {
		r.fail(ErrEncoding)
	}
	return v == 1
}

func (r *reader) fixed() (v [32]byte) {
	copy(v[:], r.take(len(v)))
	return v
}

// A copy: a caller reusing its buffer must not change what was verified.
func (r *reader) bytes() []byte {
	return bytes.Clone(r.take(int(binary.BigEndian.Uint16(r.take(2)))))
}

func (r *reader) done() error {
	if r.err == nil && len(r.b) != 0 {
		r.err = ErrEncoding
	}
	return r.err
}

// Printable ASCII without spaces, 1 to 255 characters: what every ID here is.
func isID(s string) bool {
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

var rpIDRE = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$`)

func checkRPID(s string) error {
	if len(s) > maxRPID || !rpIDRE.MatchString(s) {
		return ErrRPID
	}
	return nil
}

// A browser makes an assertion for the RP ID only on that host or one below it, so any other
// origin in the set is a mistake or an attempt.
func checkOrigins(origins []string, rpID string) error {
	if len(origins) < 1 || len(origins) > MaxOrigins {
		return ErrOrigins
	}
	seen := map[string]bool{}
	for _, o := range origins {
		if protocol.ValidateOrigin(o) != nil || seen[o] {
			return ErrOrigins
		}
		seen[o] = true
		host, _, _ := strings.Cut(strings.TrimPrefix(o, "https://"), ":")
		if host != rpID && !strings.HasSuffix(host, "."+rpID) {
			return ErrOrigins
		}
	}
	return nil
}
