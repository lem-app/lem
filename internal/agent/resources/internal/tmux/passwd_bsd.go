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

package tmux

import (
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
)

// The parsers behind platform_darwin.go, built on every platform so the
// Linux lanes test them (ADR-0008 §9.1).

// parseMasterPasswd parses `id -P <uid>`: one master.passwd(5) line of 10
// fields, name:passwd:uid:gid:class:change:expire:gecos:home:shell, e.g.
// "runner:********:501:20::0:0:Anka:/Users/runner:/bin/bash" (ADR-0008
// §4.1, run S1). The line must be uid's, and home and shell absolute;
// anything else is an error, never a guess.
func parseMasterPasswd(out []byte, uid uint32) (Account, error) {
	s, ok := strings.CutSuffix(string(out), "\n")
	if !ok || strings.ContainsAny(s, "\n\r\x00") {
		return Account{}, fmt.Errorf("id -P: not one line: %q", out)
	}
	f := strings.Split(s, ":")
	if len(f) != 10 {
		return Account{}, fmt.Errorf("id -P: %d fields, want 10", len(f))
	}
	n, err := strconv.ParseUint(f[2], 10, 32)
	if err != nil || uint32(n) != uid {
		return Account{}, fmt.Errorf("id -P: entry for uid %q, want %d", f[2], uid)
	}
	home, shell := f[8], f[9]
	if !filepath.IsAbs(home) || !filepath.IsAbs(shell) {
		return Account{}, fmt.Errorf("id -P: home %q or shell %q is not absolute", home, shell)
	}
	return Account{UID: uid, Home: home, Shell: shell}, nil
}

// parseBootSessionUUID checks kern.bootsessionuuid: a UUID in its
// 8-4-4-4-12 hexadecimal form, e.g. "0D2444FC-8BAB-4C97-B82E-60A3CDC37283"
// (run S1). It is a new value at every boot, like Linux's boot_id.
func parseBootSessionUUID(s string) (string, error) {
	if len(s) != 36 {
		return "", fmt.Errorf("kern.bootsessionuuid: %q is not a UUID", s)
	}
	for i, c := range s {
		switch {
		case i == 8 || i == 13 || i == 18 || i == 23:
			if c != '-' {
				return "", fmt.Errorf("kern.bootsessionuuid: %q is not a UUID", s)
			}
		case '0' <= c && c <= '9', 'a' <= c && c <= 'f', 'A' <= c && c <= 'F':
		default:
			return "", fmt.Errorf("kern.bootsessionuuid: %q is not a UUID", s)
		}
	}
	return s, nil
}
