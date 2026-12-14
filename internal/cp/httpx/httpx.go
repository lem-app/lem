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

package httpx

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"strings"

	"github.com/lem-app/lem/internal/protocol/wire"
)

const MaxBody = 4 << 10

// A response the contract would refuse is never sent.
func Reply(w http.ResponseWriter, r *http.Request, status int, name string, v any) {
	b, err := json.Marshal(v)
	if err == nil {
		_, err = wire.Validate(wire.ChanHTTP, name, b)
	}
	if err != nil {
		Internal(w, r, err)
		return
	}
	writeBody(w, status, b)
}

func writeBody(w http.ResponseWriter, status int, b []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(b)
}

func Problem(w http.ResponseWriter, code string) {
	p, err := wire.NewProblem(code)
	if err != nil {
		slog.Error("cp: unknown problem code", "code", code)
		p, _ = wire.NewProblem("internal")
	}
	b, _ := json.Marshal(p)
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_, _ = w.Write(b)
}

func ProblemContact(w http.ResponseWriter, code, contact string) {
	p, err := wire.NewProblem(code)
	if err != nil {
		Problem(w, code)
		return
	}
	p.Contact = contact
	b, _ := json.Marshal(p)
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_, _ = w.Write(b)
}

// Only for a limit that is the caller's, or whose name tells the caller nothing
// about anyone else.
func LimitReached(w http.ResponseWriter, limit string) {
	p, err := wire.NewProblem("limit_reached")
	if err != nil {
		Problem(w, "limit_reached")
		return
	}
	p.Limit = limit
	b, _ := json.Marshal(p)
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_, _ = w.Write(b)
}

func RateLimitedNetwork(w http.ResponseWriter) {
	p, err := wire.NewProblem("rate_limited")
	if err != nil {
		Problem(w, "rate_limited")
		return
	}
	p.Scope = wire.ScopeNetwork
	b, _ := json.Marshal(p)
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_, _ = w.Write(b)
}

func NotFound(w http.ResponseWriter) { Problem(w, "not_found") }

func Internal(w http.ResponseWriter, r *http.Request, err error) {
	slog.Error("cp: internal error", "method", r.Method, "path", r.URL.Path, "err", err)
	Problem(w, "internal")
}

func Decode(w http.ResponseWriter, r *http.Request, name string) (any, bool) {
	return DecodeLimit(w, r, name, MaxBody)
}

func DecodeLimit(w http.ResponseWriter, r *http.Request, name string, limit int64) (any, bool) {
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mt != "application/json" {
		Problem(w, "bad_request")
		return nil, false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			Problem(w, "too_large")
		} else {
			Problem(w, "bad_request")
		}
		return nil, false
	}
	v, err := wire.Decode(wire.ChanHTTP, name, body)
	if err != nil {
		Problem(w, "bad_request")
		return nil, false
	}
	return v, true
}

func EmptyBody(w http.ResponseWriter, r *http.Request, name string) bool {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxBody))
	if err == nil {
		_, err = wire.Validate(wire.ChanHTTP, name, body)
	}
	if err != nil {
		Problem(w, "bad_request")
		return false
	}
	return true
}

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

// Enable trustProxy only behind a proxy that overwrites X-Real-IP (Caddy passes a
// client-supplied one through unless told otherwise).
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

func IsUpgrade(r *http.Request) bool {
	for _, v := range r.Header.Values("Upgrade") {
		for _, tok := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), "websocket") {
				return true
			}
		}
	}
	for _, v := range r.Header.Values("Connection") {
		for _, tok := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), "upgrade") {
				return true
			}
		}
	}
	return false
}
