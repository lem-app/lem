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

// The body is signed whole and holds coturn_boot and seq, so the signature covers
// boot, seq and usage.

const SignatureHeader = "X-Lem-Relay-Signature"

const (
	MaxReportBytes = 1 << 20
	MaxUsage       = 4096
)

// 2^53: JSON-safe.
const maxCount = 1 << 53

type Report struct {
	CoturnBoot string `json:"coturn_boot"`
	Seq        int64  `json:"seq"`
	SpanMS     int64  `json:"span_ms"`
	Allocs     int64  `json:"allocs"`
	// Charged to no one.
	Unmapped int64 `json:"unmapped"`
	Usage    []Use `json:"usage"`
}

type Use struct {
	Handle string `json:"handle"`
	Bytes  int64  `json:"bytes"`
}

type Answer struct {
	Over       []string `json:"over"`
	FailClosed string   `json:"fail_closed,omitempty"`
	Alert      string   `json:"alert,omitempty"`
}

// The meter ends every session once its reports go unacknowledged for StaleAfter, so no
// honest report covers much more than that and an interval or two.
const MaxSpan = 10 * time.Minute

var (
	bootRe   = regexp.MustCompile(`^[0-9a-f]{32}$`)
	handleRe = regexp.MustCompile(`^[a-z2-7]{16}$`)
)

func Sign(key, body []byte) string {
	m := hmac.New(sha256.New, key)
	m.Write(body)
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func Verify(key, body []byte, sig string) bool {
	got, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil || len(got) != sha256.Size {
		return false
	}
	m := hmac.New(sha256.New, key)
	m.Write(body)
	return hmac.Equal(got, m.Sum(nil))
}

func (r Report) Encode() ([]byte, error) { return json.Marshal(r) }

// Strict: the body must be exactly Encode's bytes for the value it decodes to.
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
