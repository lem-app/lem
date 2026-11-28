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

package streamtype

// ADR-0001 defect 1, proxy side: an HTTPS or WSS proxy target is verified
// like any other TLS peer, local or not. httptest's TLS server is
// self-signed and on loopback, which upstream treated as "local, skip
// verification".

import (
	"crypto/tls"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/gorilla/websocket"
)

func untrustedTLSTarget(t *testing.T) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var reached atomic.Int32
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// HEAD is the scheme probe, which carries nothing.
		if r.Method == http.MethodHead {
			return
		}
		reached.Add(1)
		if websocket.IsWebSocketUpgrade(r) {
			if c, err := up.Upgrade(w, r, nil); err == nil {
				_ = c.Close()
			}
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &reached
}

func TestProxyRefusesAnUntrustedHTTPSTarget(t *testing.T) {
	srv, reached := untrustedTLSTarget(t)
	h := NewHTTPProxy(strings.TrimPrefix(srv.URL, "https://"), "uid", "lem.test", "", false)
	if err := h.OnConnect("/"); err != nil {
		t.Fatalf("OnConnect: %v", err)
	}
	if got := h.Scheme(); got != "https" {
		t.Fatalf("scheme = %q, want https: the probe must still recognise a TLS target", got)
	}

	req, err := http.NewRequest(http.MethodGet, srv.URL+"/", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := h.transport().RoundTrip(req)
	if err == nil {
		_ = resp.Body.Close()
	}
	var verr *tls.CertificateVerificationError
	if !errors.As(err, &verr) {
		t.Errorf("RoundTrip = %v, want a certificate verification error", err)
	}
	if n := reached.Load(); n != 0 {
		t.Errorf("%d request(s) reached a target whose certificate does not verify", n)
	}
}

// httpsResolver is a paired HTTPHandler's view of an HTTPS session. It
// also answers upstream's SkipVerify question with "yes", which is what an
// HTTPHandler said for a loopback target before the fix.
type httpsResolver struct{ target string }

func (r httpsResolver) ResolveTarget(string) (string, string) { return r.target, "/ws" }
func (r httpsResolver) Scheme() string                        { return "https" }
func (r httpsResolver) SkipVerify() bool                      { return true }

func TestProxyRefusesAnUntrustedWSSTarget(t *testing.T) {
	srv, reached := untrustedTLSTarget(t)
	h := NewWebSocket(httpsResolver{target: strings.TrimPrefix(srv.URL, "https://")}, "", false)
	s := newTCPTestStreamID(7)
	open, _ := json.Marshal(map[string]string{"pathname": "/ws"})
	if err := h.OnSYN(s, open, false); err != nil {
		t.Fatalf("OnSYN: %v", err)
	}
	if f := nextTCPFrame(t, s); f.IsSYN() || !f.IsFIN() {
		t.Errorf("first frame flags = %#x, want FIN alone: the WSS dial must fail", f.Flags)
	}
	if n := reached.Load(); n != 0 {
		t.Errorf("%d WebSocket handshake(s) reached a target whose certificate does not verify", n)
	}
	_ = h.OnFIN(s, nil)
}
