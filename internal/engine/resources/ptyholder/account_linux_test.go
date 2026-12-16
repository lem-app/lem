// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
)

// The shell a terminal starts, and the home it starts in, are the user's account's: whatever
// set the holder's environment does not choose what runs in every terminal.
func TestShellAndHomeComeFromTheUserDatabase(t *testing.T) {
	uid := strconv.Itoa(os.Getuid())
	out, err := exec.Command("getent", "passwd", uid).Output()
	if err != nil {
		t.Skipf("getent passwd %s: %v", uid, err)
	}
	f := strings.Split(strings.TrimSpace(string(out)), ":")
	if len(f) != 7 {
		t.Fatalf("getent passwd %s: %q", uid, out)
	}
	home, shell := f[5], f[6]
	if shell == "/bin/false" {
		t.Skip("the test user's own shell is /bin/false")
	}
	t.Setenv("SHELL", "/bin/false")
	t.Setenv("HOME", t.TempDir())
	acct, err := lookupAccount(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if acct.Shell != shell || acct.Home != home {
		t.Fatalf("the holder's account has shell %q and home %q; the user database says %q and %q", acct.Shell, acct.Home, shell, home)
	}
}
