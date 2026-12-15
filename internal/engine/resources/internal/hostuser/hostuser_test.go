// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package hostuser

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

func TestCheckSocketDirDeniedBits(t *testing.T) {
	uid := os.Geteuid()
	dir := filepath.Join(t.TempDir(), "run")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "x.sock")
	for _, c := range []struct {
		mode, deny os.FileMode
		ok         bool
	}{
		{0o700, 0o077, true}, {0o750, 0o077, false}, {0o701, 0o077, false}, {0o755, 0o077, false},
		{0o755, 0o022, true}, {0o775, 0o022, false}, {0o757, 0o022, false},
	} {
		if err := os.Chmod(dir, c.mode); err != nil {
			t.Fatal(err)
		}
		if err := CheckSocketDir("test socket", sock, uid, c.deny); (err == nil) != c.ok {
			t.Errorf("mode %v, denied bits %v: %v", c.mode, c.deny, err)
		}
	}
	_ = os.Chmod(dir, 0o700)
	if err := CheckSocketDir("test socket", sock, uid+1, 0o077); err == nil || !strings.Contains(err.Error(), "not owned") {
		t.Errorf("another uid's directory: %v", err)
	}
	if err := CheckSocketDir("test socket", "run/x.sock", uid, 0o077); err == nil {
		t.Error("a relative path accepted")
	}
}

func TestResolveCwdRefusal(t *testing.T) {
	home := t.TempDir()
	odd := filepath.Join(home, "a#b;c")
	if err := os.Mkdir(odd, 0o700); err != nil {
		t.Fatal(err)
	}
	uid := uint32(os.Getuid())
	// A server that takes the path literally refuses no character; one that would read it as
	// more than a path says which.
	if got, err := ResolveCwd(odd, uid, home, nil); err != nil || filepath.Base(got) != "a#b;c" {
		t.Errorf("with nothing refused: %q, %v", got, err)
	}
	if _, err := ResolveCwd(odd, uid, home, func(s string) bool { return strings.Contains(s, "#") }); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Errorf("with # refused: %v", err)
	}
	if got, err := ResolveCwd("", uid, home, nil); err != nil || got == "" {
		t.Errorf("the home directory by default: %q, %v", got, err)
	}
	if _, err := ResolveCwd(home, uid+1, home, nil); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Errorf("a directory that is not the user's: %v", err)
	}
}
