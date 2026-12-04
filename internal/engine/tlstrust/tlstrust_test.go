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

package tlstrust

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func get(t *testing.T, srv *httptest.Server) error {
	t.Helper()
	cfg, err := ClientConfig()
	if err != nil {
		return err
	}
	c := &http.Client{Transport: &http.Transport{TLSClientConfig: cfg}}
	resp, err := c.Get(srv.URL)
	if err == nil {
		_ = resp.Body.Close()
	}
	return err
}

func writeFile(t *testing.T, data []byte) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestClientConfig(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer srv.Close()
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})

	for _, tc := range []struct {
		name    string
		env     string
		wantErr string // "" means the request must succeed
	}{
		{"system store only", "", "certificate"},
		{"the server's CA", writeFile(t, caPEM), ""},
		{"a file with no certificate", writeFile(t, []byte("not a certificate\n")), "no PEM certificate"},
		{"a missing file", filepath.Join(t.TempDir(), "absent.pem"), "no such file"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("XDG_CONFIG_HOME", t.TempDir()) // no ca.pem
			t.Setenv(CAFileEnv, tc.env)
			err := get(t, srv)
			switch {
			case tc.wantErr == "" && err != nil:
				t.Fatalf("GET = %v, want success", err)
			case tc.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tc.wantErr)):
				t.Fatalf("GET = %v, want an error mentioning %q", err, tc.wantErr)
			}
		})
	}
}

// ADR-0005 §12, I-14 in Go: $XDG_CONFIG_HOME/lem/ca.pem is trusted when it
// exists; LEM_CA_FILE, when set, wins over it; an unusable ca.pem is loud.
func TestConfigCAFile(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer srv.Close()
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	// httptest servers share one certificate, so the other CA is made here.
	otherKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "other CA"}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	otherDER, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &otherKey.PublicKey, otherKey)
	if err != nil {
		t.Fatal(err)
	}
	otherPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: otherDER})

	cfg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", cfg)
	t.Setenv(CAFileEnv, "")
	if ConfigCAFile() != filepath.Join(cfg, "lem", "ca.pem") {
		t.Fatalf("ConfigCAFile %s", ConfigCAFile())
	}
	if err := get(t, srv); err == nil {
		t.Fatal("trusted without any CA file")
	}
	if err := os.MkdirAll(filepath.Join(cfg, "lem"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(ConfigCAFile(), caPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := get(t, srv); err != nil {
		t.Fatalf("with ca.pem: %v", err)
	}
	t.Setenv(CAFileEnv, writeFile(t, otherPEM))
	if err := get(t, srv); err == nil {
		t.Fatal("LEM_CA_FILE did not win over ca.pem")
	}
	t.Setenv(CAFileEnv, "")
	if err := os.WriteFile(ConfigCAFile(), []byte("garbage\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := get(t, srv); err == nil || !strings.Contains(err.Error(), "ca.pem") {
		t.Fatalf("an unusable ca.pem: %v", err)
	}
}

// The engine's TLS client, as ClientConfig builds it, offers the
// post-quantum hybrid X25519MLKEM768 first and negotiates it with a server
// that has it (Go's default; ADR-0006 §4.3, amended 2026-12-03): no
// CurvePreferences or MaxVersion may take it away.
func TestClientConfigOffersHybrid(t *testing.T) {
	var mu sync.Mutex
	var hello *tls.ClientHelloInfo
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	srv.TLS = &tls.Config{GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
		mu.Lock()
		hello = h
		mu.Unlock()
		return nil, nil
	}}
	srv.StartTLS()
	defer srv.Close()
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv(CAFileEnv, writeFile(t, caPEM))

	cfg, err := ClientConfig()
	if err != nil {
		t.Fatal(err)
	}
	c := &http.Client{Transport: &http.Transport{TLSClientConfig: cfg}}
	resp, err := c.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()

	mu.Lock()
	defer mu.Unlock()
	if hello == nil {
		t.Fatal("the server saw no ClientHello")
	}
	if len(hello.SupportedCurves) == 0 || hello.SupportedCurves[0] != tls.X25519MLKEM768 {
		t.Errorf("SECURE: the ClientHello's supported groups are %v; want X25519MLKEM768 first", hello.SupportedCurves)
	}
	if !slices.Contains(hello.SupportedVersions, tls.VersionTLS13) {
		t.Errorf("SECURE: the ClientHello offers versions %v; want TLS 1.3 (the hybrid needs it)", hello.SupportedVersions)
	}
	if st := resp.TLS; st == nil || st.Version != tls.VersionTLS13 || st.CurveID != tls.X25519MLKEM768 {
		t.Errorf("SECURE: negotiated %+v; want TLS 1.3 with X25519MLKEM768", st)
	}
}

// Nothing the engine builds may turn verification off.
func TestClientConfigNeverSkipsVerification(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer srv.Close()
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	for _, env := range []string{"", writeFile(t, caPEM)} {
		t.Setenv(CAFileEnv, env)
		c, err := ClientConfig()
		if err != nil {
			t.Fatalf("LEM_CA_FILE=%q: %v", env, err)
		}
		if c.InsecureSkipVerify || c.VerifyPeerCertificate != nil || c.VerifyConnection != nil {
			t.Errorf("LEM_CA_FILE=%q: config weakens verification: %+v", env, c)
		}
	}
}
