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
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"

	"github.com/lem-app/lem/internal/agent/resources/resource"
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
		return "", resource.Errorf(resource.ErrInvalidArgument, "cwd is not owned by the agent's user", resolved)
	}
	return resolved, nil
}

// Account is the agent user's passwd entry: the login shell and home come
// from here, never from $SHELL or $HOME (§3.2, T11).
type Account struct {
	UID   uint32
	Home  string
	Shell string
}

// LookupAccount reads uid's passwd entry through getent (so NSS sources
// count, like getpwuid(3)), falling back to /etc/passwd where getent is
// missing.
func LookupAccount(ctx context.Context, uid uint32) (Account, error) {
	id := strconv.FormatUint(uint64(uid), 10)
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if out, err := exec.CommandContext(ctx, "getent", "passwd", id).Output(); err == nil {
		if a, ok := parsePasswd(out, uid); ok {
			return a, nil
		}
	}
	b, err := os.ReadFile("/etc/passwd")
	if err != nil {
		return Account{}, err
	}
	if a, ok := parsePasswd(b, uid); ok {
		return a, nil
	}
	return Account{}, fmt.Errorf("no passwd entry for uid %d", uid)
}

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
