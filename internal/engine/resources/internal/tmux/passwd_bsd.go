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

// On macOS gecos is the Full Name and may hold ':', so the line is read from both ends.
// `id -P 501` first looks up a user named 501, so the uid must match.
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
	for _, i := range []int{3, 5, 6} {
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

const fallbackShell = "/bin/zsh"

// Falls back rather than fails: an offline network account or a slow opendirectoryd at
// LaunchAgent start would otherwise make lem engine run exit at every restart.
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
