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

// Package tlstrust is the agent's one TLS trust decision (ADR-0001 defect
// 1). Every outbound TLS connection the agent makes, to the signaling
// server or to a proxied HTTPS/WSS target, verifies the peer's chain and
// host name against the system trust store plus, when LEM_CA_FILE is set,
// the CA certificates in that file, or else, when it exists, the ca.pem
// that `lem install --ca-file` placed. There is no switch that turns
// verification off.
package tlstrust

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// CAFileEnv names a PEM file of extra CA certificates to trust on top of
// the system store: a self-hosted control plane's private CA, say. Unset
// or empty means the system store alone.
const CAFileEnv = "LEM_CA_FILE"

// ClientConfig returns a TLS client configuration that verifies
// normally, with LEM_CA_FILE (read now) added to the roots.
//
// It fails if LEM_CA_FILE is set but cannot be used. Callers then refuse
// to connect rather than fall back to the system store alone: a configured
// trust anchor that silently went missing should be loud.
func ClientConfig() (*tls.Config, error) {
	roots, err := rootCAs()
	if err != nil {
		return nil, err
	}
	return &tls.Config{RootCAs: roots}, nil
}

// ConfigCAFile is the CA file `lem install --ca-file` places
// (ADR-0005 §6.4, §12): $XDG_CONFIG_HOME/lem/ca.pem, default
// ~/.config/lem/ca.pem. When it exists the agent and lem enroll trust it on
// top of the system store; LEM_CA_FILE, when set, wins over it (I-14).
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
