// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build darwin

package hostuser

import (
	"context"
	"os"
	"os/exec"
	"os/user"
	"strconv"
	"strings"
	"testing"
)

func TestDarwinLookupAccount(t *testing.T) {
	uid := uint32(os.Getuid())
	a, err := LookupAccount(context.Background(), uid)
	if err != nil {
		t.Fatal(err)
	}
	u, err := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	if err != nil {
		t.Fatal(err)
	}
	if a.UID != uid || a.Home != u.HomeDir {
		t.Fatalf("id -P %+v, os/user home %q", a, u.HomeDir)
	}
	out, err := exec.Command("/usr/bin/dscl", "/Search", "-read", "/Users/"+u.Username, "UserShell").Output()
	if err != nil {
		t.Fatalf("dscl: %v", err)
	}
	if want := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(string(out)), "UserShell:")); a.Shell != want {
		t.Fatalf("id -P shell %q, dscl %q", a.Shell, want)
	}
	if fi, err := os.Stat(a.Shell); err != nil || fi.Mode()&0o111 == 0 {
		t.Fatalf("shell %q: %v", a.Shell, err)
	}
	if _, err := LookupAccount(context.Background(), 4242424); err == nil {
		t.Fatal("an account for uid 4242424")
	}
	t.Logf("LookupAccount(%d) from id -P: home %s, shell %s (dscl and os/user agree)", uid, a.Home, a.Shell)

	// The macOS job gives the second user a Full Name with a colon,
	// which id -P prints raw.
	other := os.Getenv("LEM_TEST_FOREIGN_USER")
	if other == "" {
		return
	}
	ou, err := user.Lookup(other)
	if err != nil {
		t.Fatal(err)
	}
	n, _ := strconv.ParseUint(ou.Uid, 10, 32)
	raw, err := exec.Command("/usr/bin/id", "-P", ou.Uid).Output()
	if err != nil {
		t.Fatal(err)
	}
	line := strings.TrimSpace(string(raw))
	if os.Getenv("LEM_TEST_REQUIRE_LIVE") == "1" && strings.Count(line, ":") < 10 {
		t.Fatalf("id -P %s: %q has no colon in its Full Name (the job sets one)", ou.Uid, line)
	}
	b, err := LookupAccount(context.Background(), uint32(n))
	if err != nil || b.Home != ou.HomeDir || b.Shell != line[strings.LastIndex(line, ":")+1:] {
		t.Fatalf("LookupAccount(%s) for %q: %+v %v", ou.Uid, line, b, err)
	}
	t.Logf("LookupAccount(%s): id -P printed %q (%d fields); home %s, shell %s, from id -P", ou.Uid, line,
		strings.Count(line, ":")+1, b.Home, b.Shell)
}

func TestDarwinReadBootID(t *testing.T) {
	id, err := ReadBootID()
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("/usr/sbin/sysctl", "-n", "kern.bootsessionuuid").Output()
	if err != nil {
		t.Fatal(err)
	}
	if want := strings.TrimSpace(string(out)); id != want {
		t.Fatalf("ReadBootID %q, sysctl -n %q", id, want)
	}
	t.Logf("ReadBootID: kern.bootsessionuuid %s", id)
}
