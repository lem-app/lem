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
	"bufio"
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"unicode"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// unsafeForTmux reports whether s may not be handed to tmux as an
// argument: tmux format-expands -c (and -s), so "#(…)" executes, and an
// argument ending in ';' is a command separator (ADR-0004 §3.2, verified
// on tmux 3.4). Control characters are refused as well.
func unsafeForTmux(s string) bool {
	if strings.ContainsAny(s, "#;") {
		return true
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

// ResolveCwd applies §3.2 to a requested working directory: absolute,
// resolved with EvalSymlinks, a directory owned by uid, and neither the
// input nor the resolved path unsafe for tmux. An empty input means home,
// which passes the same checks. tmux receives the returned string, never
// the input.
func ResolveCwd(in string, uid uint32, home string) (string, error) {
	if in == "" {
		in = home
	}
	if !filepath.IsAbs(in) {
		return "", resource.Errorf(resource.ErrInvalidArgument, "cwd must be an absolute path", in)
	}
	if unsafeForTmux(in) {
		return "", resource.Errorf(resource.ErrInvalidArgument, "cwd contains a character that is not allowed", in)
	}
	resolved, err := filepath.EvalSymlinks(in)
	if err != nil {
		return "", resource.Errorf(resource.ErrInvalidArgument, "cwd does not exist", err.Error())
	}
	if unsafeForTmux(resolved) {
		return "", resource.Errorf(resource.ErrInvalidArgument, "cwd contains a character that is not allowed", resolved)
	}
	fi, err := os.Stat(resolved)
	if err != nil || !fi.IsDir() {
		return "", resource.Errorf(resource.ErrInvalidArgument, "cwd is not a directory", resolved)
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != uid {
		return "", resource.Errorf(resource.ErrInvalidArgument, "cwd is not owned by the engine's user", resolved)
	}
	return resolved, nil
}

// Account is the engine user's passwd entry: the login shell and home come
// from here, never from $SHELL or $HOME (§3.2, T11).
type Account struct {
	UID   uint32
	Home  string
	Shell string
}

// LookupAccount (platform_other.go, platform_darwin.go) reads uid's entry
// from the platform's account database.

func parsePasswd(b []byte, uid uint32) (Account, bool) {
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		f := strings.Split(sc.Text(), ":")
		if len(f) != 7 {
			continue
		}
		n, err := strconv.ParseUint(f[2], 10, 32)
		if err != nil || uint32(n) != uid {
			continue
		}
		if !filepath.IsAbs(f[5]) || !filepath.IsAbs(f[6]) {
			return Account{}, false
		}
		return Account{UID: uid, Home: f[5], Shell: f[6]}, true
	}
	return Account{}, false
}
