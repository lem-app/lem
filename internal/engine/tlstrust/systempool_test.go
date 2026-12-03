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
	"crypto/x509"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
)

// The child half of TestExportToSystemPool: a fresh process, whose system
// pool is loaded only after ExportToSystemPool, as the engine's is.
const childEnv = "LEM_TLSTRUST_CHILD_URL"

// ADR-0006 §3.6: pion's turns: client verifies coturn against the system
// pool alone, so the engine puts its private CA there. A server whose
// certificate only LEM_CA_FILE trusts is then reached by a client with no
// tls.Config of Lem's, and the public roots stay in the pool.
func TestExportToSystemPool(t *testing.T) {
	if url := os.Getenv(childEnv); url != "" {
		what, err := ExportToSystemPool()
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("export: %s", what)
		resp, err := http.Get(url) // the default transport: the system pool only
		if err != nil {
			t.Fatalf("a client with no tls.Config of Lem's: %v", err)
		}
		_ = resp.Body.Close()
		pool, err := x509.SystemCertPool()
		if err != nil {
			t.Fatal(err)
		}
		//nolint:staticcheck // Subjects only counts the pool's roots here.
		if n := len(pool.Subjects()); n < 2 {
			t.Fatalf("the system pool holds %d certificates: the public roots are gone", n)
		}
		return
	}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer srv.Close()
	ca := writeFile(t, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}))
	run := func(extra ...string) (string, error) {
		cmd := exec.Command(os.Args[0], "-test.run", "^TestExportToSystemPool$", "-test.v")
		var env []string
		for _, e := range os.Environ() {
			if !strings.HasPrefix(e, systemPoolEnv+"=") && !strings.HasPrefix(e, CAFileEnv+"=") {
				env = append(env, e)
			}
		}
		cmd.Env = append(env, append([]string{childEnv + "=" + srv.URL}, extra...)...)
		out, err := cmd.CombinedOutput()
		return string(out), err
	}
	if out, err := run(CAFileEnv + "=" + ca); err != nil {
		t.Fatalf("with LEM_CA_FILE: %v\n%s", err, out)
	}
	// Without the extra CA the same client is refused: the export is what
	// made the difference.
	if out, err := run("XDG_CONFIG_HOME=" + t.TempDir()); err == nil || !strings.Contains(out, "a client with no tls.Config") {
		t.Fatalf("without LEM_CA_FILE the server was trusted: %v\n%s", err, out)
	}
	// An SSL_CERT_FILE the user set is left alone.
	t.Setenv(CAFileEnv, ca)
	t.Setenv(systemPoolEnv, "/nonexistent")
	if what, err := ExportToSystemPool(); err != nil || os.Getenv(systemPoolEnv) != "/nonexistent" || !strings.Contains(what, "set already") {
		t.Fatalf("SSL_CERT_FILE replaced: %q %v", what, err)
	}
}
