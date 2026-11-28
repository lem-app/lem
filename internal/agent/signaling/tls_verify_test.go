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

package signaling

// ADR-0001 defect 1: the listener's signaling connection must verify the
// server certificate. httptest's TLS server is self-signed, so it stands
// in for a signaling server (or an on-path attacker) the agent does not
// trust.

import (
	"crypto/tls"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/gorilla/websocket"
)

// tlsSignalingServer accepts one WebSocket and closes it, recording
// whether any request got through the TLS handshake.
func tlsSignalingServer(t *testing.T) (*httptest.Server, *atomic.Bool) {
	t.Helper()
	var reached atomic.Bool
	up := websocket.Upgrader{}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Set before the 101 goes out, so a client that saw the upgrade
		// always sees this too. Reaching here needs a completed handshake.
		reached.Store(true)
		if c, err := up.Upgrade(w, r, nil); err == nil {
			_ = c.Close()
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &reached
}

// writeServerCA writes the test server's certificate as a PEM CA file.
func writeServerCA(t *testing.T, srv *httptest.Server) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "ca.pem")
	block := &pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}
	if err := os.WriteFile(path, pem.EncodeToMemory(block), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func listenerFor(t *testing.T, srv *httptest.Server) *Client {
	t.Helper()
	c := testClient(t)
	c.ServerWS = "wss://" + strings.TrimPrefix(srv.URL, "https://") + "/ws/device/" + c.ID.UID
	return c
}

func TestListenerRefusesAnUntrustedSignalingCertificate(t *testing.T) {
	t.Setenv("LEM_CA_FILE", "")
	srv, reached := tlsSignalingServer(t)

	err := listenerFor(t, srv).connectOnce(func(Message) {})
	var verr *tls.CertificateVerificationError
	if !errors.As(err, &verr) {
		t.Errorf("connectOnce = %v, want a certificate verification error", err)
	}
	if reached.Load() {
		t.Error("the listener opened a signaling socket over TLS it could not verify")
	}
}

func TestListenerTrustsTheCAInLEM_CA_FILE(t *testing.T) {
	srv, reached := tlsSignalingServer(t)
	t.Setenv("LEM_CA_FILE", writeServerCA(t, srv))

	err := listenerFor(t, srv).connectOnce(func(Message) {})
	var verr *tls.CertificateVerificationError
	if errors.As(err, &verr) {
		t.Fatalf("connectOnce = %v, but LEM_CA_FILE names the server's CA", err)
	}
	if !reached.Load() {
		t.Errorf("connectOnce = %v, and the socket never opened", err)
	}
}
