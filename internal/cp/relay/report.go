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

package relay

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"time"
)

// The meter's report (ADR-0006 Appendix C.5), POST /v1/relay/report. It is
// not a browser message, so it is not in the wire catalogue: the meter and
// the CP are one binary, and this file is the contract between them.
//
// The body is signed whole: SignatureHeader carries unpadded base64url of
// HMAC-SHA256(K_m, body), K_m = turn.MeterKey(TURN secret). The body holds
// coturn_boot and seq, so the signature covers boot ‖ seq ‖ usage.

// SignatureHeader carries a report's signature.
const SignatureHeader = "X-Lem-Relay-Signature"

// MaxReportBytes caps a report's body; MaxUsage its usage entries.
const (
	MaxReportBytes = 1 << 20
	MaxUsage       = 4096
)

// maxCount is the largest count a report may carry (2^53: JSON-safe).
const maxCount = 1 << 53

// Report is one report: the usage the meter read from coturn's log since
// the previous report of the same coturn process.
type Report struct {
	// CoturnBoot names the coturn process whose log lines these are: 32
	// lower-case hex characters, chosen by the meter at the process's
	// "Coturn Version" banner.
	CoturnBoot string `json:"coturn_boot"`
	// Seq numbers the boot's reports from 1, each one higher.
	Seq int64 `json:"seq"`
	// SpanMS is the time the report covers, in milliseconds: since the
	// meter's previous report (or its start). The CP clamps each user's
	// bytes to R × max(this, the time since the previous report arrived,
	// F), capped at MaxSpan (review relay-allowance-1 S-2).
	SpanMS int64 `json:"span_ms"`
	// Allocs is how many allocations coturn made in the interval
	// ("allocation new" lines).
	Allocs int64 `json:"allocs"`
	// Unmapped is the bytes of sessions with no allocation the meter saw:
	// charged to no one.
	Unmapped int64 `json:"unmapped"`
	// Usage is each handle's bytes, rb + sb of its sessions' usage and
	// peer usage lines.
	Usage []Use `json:"usage"`
}

// Use is one handle's bytes.
type Use struct {
	Handle string `json:"handle"`
	Bytes  int64  `json:"bytes"`
}

// Answer is the CP's reply to a counted (or already counted) report.
type Answer struct {
	// Over lists the handles of every user at or over the allowance this
	// month: the meter ends their sessions and every new one it sees.
	Over []string `json:"over"`
	// FailClosed, when set, is why the CP refuses relay to everyone now
	// (Appendix C.7): the meter raises the TURN host's warning.
	FailClosed string `json:"fail_closed,omitempty"`
	// Alert, when set, is a warning for the operator that refuses no one
	// (the mint trigger): the meter raises the TURN host's warning.
	Alert string `json:"alert,omitempty"`
}

// MaxSpan caps the span a report may claim for its clamp: the meter ends
// every session once its reports go unacknowledged for StaleAfter, so no
// honest report covers much more than that and an interval or two.
const MaxSpan = 10 * time.Minute

var (
	bootRe   = regexp.MustCompile(`^[0-9a-f]{32}$`)
	handleRe = regexp.MustCompile(`^[a-z2-7]{16}$`)
)

// Sign returns body's signature under key.
func Sign(key, body []byte) string {
	m := hmac.New(sha256.New, key)
	m.Write(body)
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

// Verify checks sig against body under key, in constant time.
func Verify(key, body []byte, sig string) bool {
	got, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil || len(got) != sha256.Size {
		return false
	}
	m := hmac.New(sha256.New, key)
	m.Write(body)
	return hmac.Equal(got, m.Sum(nil))
}

// Encode is a report's one encoding: what the meter sends and signs.
func (r Report) Encode() ([]byte, error) { return json.Marshal(r) }

// ParseReport decodes a report strictly: exactly Encode's bytes for the
// value it decodes to (so no unknown, missing, duplicate or case-folded
// member, and no other spelling of a number), counts in range, handles in
// the handle alphabet and each named once.
func ParseReport(body []byte) (Report, error) {
	var r Report
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&r); err != nil {
		return Report{}, err
	}
	if dec.More() {
		return Report{}, errors.New("relay: trailing data")
	}
	if !bootRe.MatchString(r.CoturnBoot) {
		return Report{}, errors.New("relay: bad coturn_boot")
	}
	if r.SpanMS < 0 || r.SpanMS > MaxSpan.Milliseconds() {
		return Report{}, errors.New("relay: span out of range")
	}
	if r.Seq < 1 || r.Seq > maxCount || r.Allocs < 0 || r.Allocs > maxCount || r.Unmapped < 0 || r.Unmapped > maxCount {
		return Report{}, errors.New("relay: count out of range")
	}
	if r.Usage == nil || len(r.Usage) > MaxUsage {
		return Report{}, errors.New("relay: bad usage list")
	}
	seen := map[string]bool{}
	for _, u := range r.Usage {
		if !handleRe.MatchString(u.Handle) || seen[u.Handle] || u.Bytes < 0 || u.Bytes > maxCount {
			return Report{}, errors.New("relay: bad usage entry")
		}
		seen[u.Handle] = true
	}
	if canon, err := r.Encode(); err != nil || !bytes.Equal(canon, body) {
		return Report{}, errors.New("relay: not the report's canonical encoding")
	}
	return r, nil
}
