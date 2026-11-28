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

// Package httpx holds the control plane's JSON request and response
// helpers and the client-address rule its rate limits use.
package httpx

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"strings"
)

// MaxBody is the largest JSON request body any control-plane endpoint takes.
const MaxBody = 16 << 10

// Error is the body of every error response: a fixed code, nothing else.
type Error struct {
	Error    string `json:"error"`
	Interval int    `json:"interval,omitempty"` // RFC 8628 slow_down
	StepUp   string `json:"step_up_url,omitempty"`
}

// JSON writes v with status.
func JSON(w http.ResponseWriter, status int, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		slog.Error("cp: encode response", "err", err)
		status, b = http.StatusInternalServerError, []byte(`{"error":"internal"}`)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(append(b, '\n'))
}

// Fail writes {"error": code}.
func Fail(w http.ResponseWriter, status int, code string) {
	JSON(w, status, Error{Error: code})
}

// NotFound is the one response for unknown and forbidden resources.
func NotFound(w http.ResponseWriter) { Fail(w, http.StatusNotFound, "not_found") }

// Internal logs err and answers 500 without detail.
func Internal(w http.ResponseWriter, r *http.Request, err error) {
	slog.Error("cp: internal error", "method", r.Method, "path", r.URL.Path, "err", err)
	Fail(w, http.StatusInternalServerError, "internal")
}

// Decode reads one JSON object of at most MaxBody bytes with no unknown
// fields into v. It requires Content-Type application/json. On failure it
// has already answered 400 (or 415) and returns false.
func Decode(w http.ResponseWriter, r *http.Request, v any) bool {
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mt != "application/json" {
		Fail(w, http.StatusUnsupportedMediaType, "unsupported_media_type")
		return false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxBody))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			Fail(w, http.StatusRequestEntityTooLarge, "too_large")
			return false
		}
		Fail(w, http.StatusBadRequest, "invalid_request")
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil || dec.More() {
		Fail(w, http.StatusBadRequest, "invalid_request")
		return false
	}
	return true
}

// Network returns the network an address is shown as: the IPv4 /24 or the
// IPv6 /48 (the approval page's start_network). "" if ip does not parse.
func Network(ip string, v4Bits, v6Bits int) string {
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return ""
	}
	bits := v6Bits
	if a.Is4() {
		bits = v4Bits
	}
	p, err := a.Prefix(bits)
	if err != nil {
		return ""
	}
	return p.String()
}

// ClientAddr returns the request's client address and its rate-limit key:
// the IPv4 address, or the IPv6 /64 (ADR-0002 §6). With trustProxy, the
// X-Real-IP header (as upstream's handler.clientIP) wins; enable it only
// behind a proxy that overwrites the header (nginx:
// `proxy_set_header X-Real-IP $remote_addr`; Caddy's reverse_proxy passes a
// client-supplied X-Real-IP through unless told otherwise). Without it,
// every client behind a proxy shares the proxy's bucket.
func ClientAddr(r *http.Request, trustProxy bool) (ip, key string) {
	raw := r.RemoteAddr
	if host, _, err := net.SplitHostPort(raw); err == nil {
		raw = host
	}
	if trustProxy {
		if v := strings.TrimSpace(r.Header.Get("X-Real-IP")); v != "" {
			raw = v
		}
	}
	a, err := netip.ParseAddr(raw)
	if err != nil {
		return "", "unknown"
	}
	a = a.Unmap().WithZone("")
	if a.Is4() {
		return a.String(), a.String()
	}
	p, err := a.Prefix(64)
	if err != nil {
		return a.String(), "unknown"
	}
	return a.String(), p.String()
}
