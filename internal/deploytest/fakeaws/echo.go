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

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

// Echo stands in for lem-control behind the production nginx (the bundle
// test's terminator checks, ADR-0006 §4.3): it answers every request with
// what reached it, so a check can see what the terminator passed, changed,
// added or dropped. A Cookie is reported by length and digest only. A
// WebSocket upgrade is accepted and then left silent, echoing only what the
// client sends, so an idle connection shows the terminator's read timeout.
type Echo struct{}

// HoldFor is how long a /__echo_hold request is held.
var HoldFor = 8 * time.Second

// EchoReply is the JSON body of every plain response.
type EchoReply struct {
	Method       string              `json:"method"`
	Host         string              `json:"host"`
	URI          string              `json:"uri"`
	Proto        string              `json:"proto"`
	Remote       string              `json:"remote"`
	Headers      map[string][]string `json:"headers"`
	CookieLen    int                 `json:"cookie_len"`
	CookieSHA256 string              `json:"cookie_sha256,omitempty"`
}

var upgrader = websocket.Upgrader{
	CheckOrigin:     func(*http.Request) bool { return true },
	ReadBufferSize:  4096,
	WriteBufferSize: 4096,
}

func (Echo) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			t, msg, err := c.ReadMessage()
			if err != nil {
				return
			}
			if err := c.WriteMessage(t, msg); err != nil {
				return
			}
		}
	}
	// A path ending in /__echo_hold is answered after HoldFor, so a check
	// can keep many requests in flight at once (the per-address limit).
	if strings.HasSuffix(r.URL.Path, "/__echo_hold") {
		select {
		case <-time.After(HoldFor):
		case <-r.Context().Done():
			return
		}
	}
	rep := EchoReply{Method: r.Method, Host: r.Host, URI: r.RequestURI, Proto: r.Proto, Remote: r.RemoteAddr,
		Headers: map[string][]string{}}
	for k, v := range r.Header {
		if k == "Cookie" {
			joined := strings.Join(v, "; ")
			rep.CookieLen = len(joined)
			sum := sha256.Sum256([]byte(joined))
			rep.CookieSHA256 = hex.EncodeToString(sum[:])
			continue
		}
		rep.Headers[k] = v
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(rep)
}
