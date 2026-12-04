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

package server_test

import (
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/cp/cptest"
)

// N5 (review of the rename): an engine still on v0.1.3 dials the endpoint
// before v0.1.4. It is answered 410 Gone with what to do, not upgraded,
// for any method, with no authentication work and no audit row (delete
// after v0.2).
func TestRetiredEngineEndpointIsGone(t *testing.T) {
	h := cptest.New(t)
	audit := func() int {
		var n int
		if err := h.Core.DB.SQL().QueryRow(`SELECT count(*) FROM audit_events`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	before := audit()
	path := "/v1/agent/control"

	// As a v0.1.3 engine dials it: a WebSocket handshake.
	u := "ws" + strings.TrimPrefix(h.CP.URL, "http") + path
	ws, resp, err := websocket.DefaultDialer.Dial(u, http.Header{"Host": {cptest.Host}, "X-Real-IP": {"192.0.2.181"}})
	if err == nil {
		_ = ws.Close()
		t.Fatal("the retired endpoint upgraded")
	}
	if resp == nil || resp.StatusCode != http.StatusGone {
		t.Fatalf("handshake: %v %+v", err, resp)
	}
	b, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if !strings.Contains(string(b), "/v1/engine/control") || !strings.Contains(string(b), "installer") {
		t.Fatalf("body %q", b)
	}

	for _, m := range []string{http.MethodGet, http.MethodPost, http.MethodHead} {
		if r := h.Do(cptest.Request{Method: m, Path: path}); r.Status != http.StatusGone {
			t.Errorf("%s: %d %s", m, r.Status, r.Body)
		}
	}
	if r := h.Do(cptest.Request{Method: http.MethodGet, Path: path + "/x"}); r.Status != http.StatusNotFound || r.Error() != "not_found" {
		t.Errorf("below it: %d %s", r.Status, r.Body)
	}
	if n := audit(); n != before {
		t.Fatalf("audit rows %d, were %d", n, before)
	}
}
