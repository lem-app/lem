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
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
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

// Nothing the agent builds may turn verification off.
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
