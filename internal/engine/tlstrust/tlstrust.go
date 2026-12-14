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

// There is no switch that turns verification off.
package tlstrust

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

const CAFileEnv = "LEM_CA_FILE"

// No curve or version settings: Go's defaults offer X25519MLKEM768 first. An unusable
// LEM_CA_FILE fails: a configured trust anchor that went missing should be loud.
func ClientConfig() (*tls.Config, error) {
	roots, err := rootCAs()
	if err != nil {
		return nil, err
	}
	return &tls.Config{RootCAs: roots}, nil
}

func ConfigCAFile() string {
	if x := os.Getenv("XDG_CONFIG_HOME"); x != "" && filepath.IsAbs(x) {
		return filepath.Join(x, "lem", "ca.pem")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".config", "lem", "ca.pem")
}

func rootCAs() (*x509.CertPool, error) {
	path, source := os.Getenv(CAFileEnv), CAFileEnv
	if path == "" {
		path, source = ConfigCAFile(), "ca.pem"
		if path == "" {
			return nil, nil
		}
		if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
			return nil, nil // nil RootCAs: crypto/tls uses the system store
		}
	}
	pool, err := x509.SystemCertPool()
	if err != nil {
		pool = x509.NewCertPool()
	}
	pem, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", source, err)
	}
	if !pool.AppendCertsFromPEM(pem) {
		return nil, fmt.Errorf("%s: no PEM certificate in %s", source, path)
	}
	return pool, nil
}

const systemPoolEnv = "SSL_CERT_FILE"

// Go scans these whatever SSL_CERT_FILE names, so the public roots stay in the pool.
var systemCertDirs = []string{"/etc/ssl/certs", "/etc/pki/tls/certs"}

// For pion's turns: client, which verifies coturn against the system pool alone.
// SSL_CERT_FILE replaces only the bundle file; the public roots must still be in a scanned
// directory, or nothing is done. Call it before anything loads the system pool.
func ExportToSystemPool() (string, error) {
	if os.Getenv(systemPoolEnv) != "" {
		return systemPoolEnv + " is set already", nil
	}
	path := os.Getenv(CAFileEnv)
	if path == "" {
		path = ConfigCAFile()
		if path == "" {
			return "no extra CA", nil
		}
		if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
			return "no extra CA", nil
		}
	}
	// Checked without loading the system pool, which Go loads once.
	pem, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	if !x509.NewCertPool().AppendCertsFromPEM(pem) {
		return "", fmt.Errorf("no PEM certificate in %s", path)
	}
	for _, d := range systemCertDirs {
		if es, err := os.ReadDir(d); err == nil && len(es) > 0 {
			if err := os.Setenv(systemPoolEnv, path); err != nil {
				return "", err
			}
			return systemPoolEnv + "=" + path, nil
		}
	}
	return "no system certificate directory to keep the public roots in the pool", nil
}
