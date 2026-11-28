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

package client

// ADR-0001 defect 1, connector side (`lem connect`, `lem cp`, the pair
// flow): the signaling socket must verify the server certificate.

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

// writeServerCA writes a test server's certificate as a PEM CA file.
func writeServerCA(t *testing.T, srv *httptest.Server) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "ca.pem")
	block := &pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}
	if err := os.WriteFile(path, pem.EncodeToMemory(block), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func connectorTLSServer(t *testing.T) (string, *httptest.Server, *atomic.Bool) {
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
	return strings.TrimPrefix(srv.URL, "https://"), srv, &reached
}

func TestConnectorRefusesAnUntrustedSignalingCertificate(t *testing.T) {
	t.Setenv("LEM_CA_FILE", "")
	for _, tc := range []struct {
		name string
		new  func(host string) *Signaling
	}{
		{"url flow", func(host string) *Signaling { return New(host, "uid") }},
		{"pair flow", NewForPair},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host, _, reached := connectorTLSServer(t)
			s := tc.new(host)
			err := s.Connect()
			if err == nil {
				s.Close()
			}
			var verr *tls.CertificateVerificationError
			if !errors.As(err, &verr) {
				t.Errorf("Connect = %v, want a certificate verification error", err)
			}
			if reached.Load() {
				t.Error("the connector opened a signaling socket over TLS it could not verify")
			}
		})
	}
}

func TestConnectorTrustsTheCAInLEM_CA_FILE(t *testing.T) {
	host, srv, reached := connectorTLSServer(t)
	t.Setenv("LEM_CA_FILE", writeServerCA(t, srv))

	s := New(host, "uid")
	if err := s.Connect(); err != nil {
		t.Fatalf("Connect = %v, but LEM_CA_FILE names the server's CA", err)
	}
	s.Close()
	if !reached.Load() {
		t.Error("Connect returned nil, but the socket never opened")
	}
}
