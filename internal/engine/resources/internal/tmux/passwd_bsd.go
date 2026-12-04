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
	"context"
	"fmt"
	"log"
	"path/filepath"
	"strconv"
	"strings"
)

// The parsers behind platform_darwin.go, built on every platform so the
// Linux lanes test them (ADR-0008 §9.1).

// parseMasterPasswd parses `id -P <uid>`: one master.passwd(5) line,
// name:passwd:uid:gid:class:change:expire:gecos:home:shell, e.g.
// "runner:********:501:20::0:0:Anka:/Users/runner:/bin/bash" (ADR-0008
// §4.1, run S1). id prints gecos raw, and on macOS it is the account's
// Full Name, which may hold ':' (review macos-runtime-1 S1). So the line is
// read from both ends: name, passwd, uid, gid, class, change and expire
// from the left, home and shell from the right, and whatever is between
// is gecos. gid, change and expire must be numbers, the uid must be the
// one asked for (`id -P 501` first looks up a user *named* 501), and home
// and shell must be absolute; anything else is an error, never a guess.
func parseMasterPasswd(out []byte, uid uint32) (Account, error) {
	s, ok := strings.CutSuffix(string(out), "\n")
	if !ok || strings.ContainsAny(s, "\n\r\x00") {
		return Account{}, fmt.Errorf("id -P: not one line: %q", out)
	}
	f := strings.Split(s, ":")
	if len(f) < 10 {
		return Account{}, fmt.Errorf("id -P: %d fields, want at least 10", len(f))
	}
	n, err := strconv.ParseUint(f[2], 10, 32)
	if err != nil || uint32(n) != uid {
		return Account{}, fmt.Errorf("id -P: entry for uid %q, want %d", f[2], uid)
	}
	for _, i := range []int{3, 5, 6} { // gid, change, expire
		if _, err := strconv.ParseInt(f[i], 10, 64); err != nil {
			return Account{}, fmt.Errorf("id -P: field %d is %q, not a number", i+1, f[i])
		}
	}
	home, shell := f[len(f)-2], f[len(f)-1]
	if !filepath.IsAbs(home) || !filepath.IsAbs(shell) {
		return Account{}, fmt.Errorf("id -P: home %q or shell %q is not absolute", home, shell)
	}
	return Account{UID: uid, Home: home, Shell: shell}, nil
}

// fallbackShell is the login shell when the directory cannot say: the
// macOS default since 10.15.
const fallbackShell = "/bin/zsh"

// lookupAccountBSD is darwin's LookupAccount: `id -P` (idP), and when it
// fails or prints no usable entry for uid, the home directory from the
// user database by uid (home), with fallbackShell. A network or mobile
// account offline at login, or a slow opendirectoryd as the LaunchAgent
// starts, then costs the user's own shell, not the engine: without an
// account, resources.New fails and `lem engine run` exits at every
// restart. Each lookup is bounded by ctx; the uid check holds on both
// paths (home must answer for exactly uid).
func lookupAccountBSD(ctx context.Context, uid uint32,
	idP func(context.Context) ([]byte, error),
	home func(uint32) (string, uint32, error),
) (Account, error) {
	out, err := idP(ctx)
	if err == nil {
		var a Account
		if a, err = parseMasterPasswd(out, uid); err == nil {
			return a, nil
		}
	}
	type res struct {
		home string
		uid  uint32
		err  error
	}
	ch := make(chan res, 1)
	go func() { h, u, err := home(uid); ch <- res{h, u, err} }()
	select {
	case r := <-ch:
		switch {
		case r.err != nil:
			return Account{}, fmt.Errorf("no account entry for uid %d: %v; user database: %w", uid, err, r.err)
		case r.uid != uid || !filepath.IsAbs(r.home):
			return Account{}, fmt.Errorf("no account entry for uid %d: %v; user database: uid %d, home %q", uid, err, r.uid, r.home)
		}
		log.Printf("tmux: id -P for uid %d: %v; home %s from the user database, shell %s", uid, err, r.home, fallbackShell)
		return Account{UID: uid, Home: r.home, Shell: fallbackShell}, nil
	case <-ctx.Done():
		return Account{}, fmt.Errorf("no account entry for uid %d: %v; user database: %w", uid, err, ctx.Err())
	}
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
