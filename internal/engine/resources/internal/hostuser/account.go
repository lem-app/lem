// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a terminal server needs to know of the engine's user and machine: the account's login
// shell and home, a working directory that is the user's own, the boot's identity, and whether
// a socket's directory is private to the user.
package hostuser

import (
	"bufio"
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// The terminal server receives the resolved string, never the input. refuse names a path the
// server could not take literally; nil refuses none.
func ResolveCwd(in string, uid uint32, home string, refuse func(string) bool) (string, error) {
	if refuse == nil {
		refuse = func(string) bool { return false }
	}
	if in == "" {
		in = home
	}
	if !filepath.IsAbs(in) {
		return "", resource.Errorf(resource.ErrInvalidArgument, "cwd must be an absolute path", in)
	}
	if refuse(in) {
		return "", resource.Errorf(resource.ErrInvalidArgument, "cwd contains a character that is not allowed", in)
	}
	resolved, err := filepath.EvalSymlinks(in)
	if err != nil {
		return "", resource.Errorf(resource.ErrInvalidArgument, "cwd does not exist", err.Error())
	}
	if refuse(resolved) {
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

// Shell and home come from here, never from $SHELL or $HOME.
type Account struct {
	UID   uint32
	Home  string
	Shell string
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

// A terminal server that outlives the engine needs the user manager to run it.
func SystemdUserRunning() error {
	rt := os.Getenv("XDG_RUNTIME_DIR")
	if rt == "" {
		return fmt.Errorf("XDG_RUNTIME_DIR is not set")
	}
	fi, err := os.Stat(filepath.Join(rt, "systemd", "private"))
	if err != nil || fi.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("no user manager socket")
	}
	return nil
}
