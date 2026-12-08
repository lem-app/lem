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

// Package httpx holds the control plane's HTTP body helpers, which speak
// the wire contract (internal/protocol/wire, docs/protocol/messages.md):
// requests are decoded with wire.Decode, responses are checked against the
// contract before they are sent, and every error is a wire.Problem. It also
// holds the client-address rule the rate limits use.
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

// MaxBody is the largest request body any control-plane endpoint takes:
// the wire contract's 4 KiB cap on every HTTP request body.
const MaxBody = 4 << 10

// Reply sends v as the wire body name, after checking it against the
// contract: a response the contract would refuse is never sent.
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

// Problem writes the wire problem body for code, with its fixed status.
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

// ProblemContact is Problem naming the deployment's abuse mailbox
// (contact "": none, and the body is Problem's): a report a limit turned
// away tells the reporter where to write instead (ADR-0011 §12.3).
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

// LimitReached is limit_reached naming the limit hit (problem limit): an
// entitlements key, or another fixed limit the schema lists. Only for a
// limit that is the caller's, or whose name tells the caller nothing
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

// RateLimitedNetwork is rate_limited with scope network: the limit hit is
// the client's wider network's (IPv4 /24, IPv6 /48), which others in it
// share, not its own address's.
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

// NotFound is the one response for unknown and forbidden resources.
func NotFound(w http.ResponseWriter) { Problem(w, "not_found") }

// Internal logs err and answers 500 internal without detail.
func Internal(w http.ResponseWriter, r *http.Request, err error) {
	slog.Error("cp: internal error", "method", r.Method, "path", r.URL.Path, "err", err)
	Problem(w, "internal")
}

// Decode reads the request body as the wire body name (Content-Type
// application/json, at most MaxBody bytes) and returns the decoded value,
// a pointer to the wire type. On failure it has answered and returns false.
func Decode(w http.ResponseWriter, r *http.Request, name string) (any, bool) {
	return DecodeLimit(w, r, name, MaxBody)
}

// DecodeLimit is Decode for a body that may be larger than MaxBody: at
// most limit bytes are read, before anything is parsed (413 too_large past
// it).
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

// EmptyBody reads a body the contract says is empty (auth.logout.request).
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

// IsUpgrade reports a WebSocket handshake, or an attempt at one: an Upgrade
// header naming websocket or a Connection header naming upgrade.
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
