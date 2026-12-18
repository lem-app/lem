// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

func (e *env) list(id, path string) (*FolderList, error) {
	e.t.Helper()
	return e.m.listFolder(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), path)
}

func entryNames(fl *FolderList) []string {
	var out []string
	for _, e := range fl.Entries {
		out = append(out, e.Name)
	}
	sort.Strings(out)
	return out
}

func entry(t *testing.T, fl *FolderList, name string) FolderEntry {
	t.Helper()
	for _, e := range fl.Entries {
		if e.Name == name {
			return e
		}
	}
	t.Fatalf("%q is not in the listing of %s: %v", name, fl.Path, entryNames(fl))
	return FolderEntry{}
}

// The terminal's folder, home and a folder named by its absolute path each list the names in
// them, with each one's kind, size and time.
func TestListSaysWhatIsInAFolder(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	if err := os.MkdirAll(filepath.Join(home, "src", "deep"), 0o700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(home, "README.md"), "# hi\n")
	write(t, filepath.Join(home, ".env"), "A=1\n")
	write(t, filepath.Join(home, "src", "app.ts"), "export {}\n")
	when := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	if err := os.Chtimes(filepath.Join(home, "README.md"), when, when); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"", ListHome, home, home + "/", home + "/src/.."} {
		fl, err := e.list(id, p)
		if err != nil {
			t.Fatalf("%q: %v", p, err)
		}
		if fl.Path != home || fl.Home != home || fl.More || fl.Unnamed != 0 {
			t.Fatalf("%q listed %q in %q, more %v, unnamed %d", p, fl.Path, fl.Home, fl.More, fl.Unnamed)
		}
		if got := strings.Join(entryNames(fl), " "); got != ".env README.md src" {
			t.Fatalf("%q listed %s", p, got)
		}
		if r := entry(t, fl, "README.md"); r.Kind != "file" || r.Size != 5 || r.MTime != when.Unix() {
			t.Fatalf("README.md: %+v", r)
		}
		if s := entry(t, fl, "src"); s.Kind != "dir" || s.Size != 0 {
			t.Fatalf("src: %+v", s)
		}
	}
	fl, err := e.list(id, filepath.Join(home, "src"))
	if err != nil {
		t.Fatal(err)
	}
	if fl.Path != filepath.Join(home, "src") || strings.Join(entryNames(fl), " ") != "app.ts deep" {
		t.Fatalf("src listed %q: %v", fl.Path, entryNames(fl))
	}
	// What goes to the page is the same listing.
	var back FolderList
	if err := json.Unmarshal(fl.JSON(), &back); err != nil || back.Path != fl.Path || len(back.Entries) != 2 {
		t.Fatalf("the listing's document %s: %v", fl.JSON(), err)
	}
}

// Listings are the owner's: a guest who may type is refused as if the terminal did not exist,
// whatever path it names.
func TestGuestListsNoFolder(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	write(t, filepath.Join(home, "a.txt"), "x")
	typist := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	for _, p := range []string{"", ListHome, home, "/"} {
		fl, err := e.m.listFolder(context.Background(), e.guestLease(typist, shrB, trm(id), protocol.ActTerminalAttach), trm(id), p)
		if resource.CodeOf(err) != resource.ErrNotFound || fl != nil {
			t.Fatalf("a guest's listing of %q: %v, want not_found", p, err)
		}
	}
}

// A link is shown as a link and never followed: not as a folder to list, not on the way to one,
// and nothing of where it points is said.
func TestListFollowsNoLink(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	outside := t.TempDir()
	if err := os.Mkdir(filepath.Join(outside, "keys"), 0o700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(outside, "keys", "id_ed25519"), "the key")
	if err := os.Symlink(outside, filepath.Join(home, "out")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "keys", "id_ed25519"), filepath.Join(home, "notes.txt")); err != nil {
		t.Fatal(err)
	}
	fl, err := e.list(id, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"out", "notes.txt"} {
		if l := entry(t, fl, n); l.Kind != "link" || l.Size != 0 {
			t.Fatalf("%s is shown as %+v, want a link and no more", n, l)
		}
	}
	if strings.Contains(string(fl.JSON()), outside) {
		t.Fatalf("the listing says where a link points: %s", fl.JSON())
	}
	for _, p := range []string{
		filepath.Join(home, "out"),
		filepath.Join(home, "out", "keys"),
		filepath.Join(home, "out") + "/",
		filepath.Join(home, "notes.txt"),
	} {
		fl, err := e.list(id, p)
		if err == nil {
			t.Fatalf("%q was listed through a link: %v", p, entryNames(fl))
		}
		if c := resource.CodeOf(err); c != resource.ErrUnsupported {
			t.Fatalf("%q: %v, want unsupported", p, err)
		}
	}
}

// One listing gives at most MaxListEntries names and MaxListBytes bytes, and says there are
// more.
func TestListIsBounded(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	many := filepath.Join(home, "many")
	if err := os.Mkdir(many, 0o700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < MaxListEntries+5; i++ {
		write(t, filepath.Join(many, fmt.Sprintf("f%05d", i)), "")
	}
	fl, err := e.list(id, many)
	if err != nil {
		t.Fatal(err)
	}
	if len(fl.Entries) != MaxListEntries || !fl.More {
		t.Fatalf("%d names, more %v, from a folder of %d", len(fl.Entries), fl.More, MaxListEntries+5)
	}

	long := filepath.Join(home, "long")
	if err := os.Mkdir(long, 0o700); err != nil {
		t.Fatal(err)
	}
	// Names of 250 bytes each, every one escaped in JSON: past the bytes long before the count.
	pad := strings.Repeat(`"`, 240)
	n := MaxListBytes/250 + 50
	for i := 0; i < n; i++ {
		write(t, filepath.Join(long, fmt.Sprintf("%s%05d", pad, i)), "")
	}
	fl, err = e.list(id, long)
	if err != nil {
		t.Fatal(err)
	}
	if b := fl.JSON(); len(b) > MaxListBytes || !fl.More || len(fl.Entries) >= n {
		t.Fatalf("a listing of %d long names is %d bytes with %d names, more %v", n, len(b), len(fl.Entries), fl.More)
	}
}

// A name that is not text, or has a character that would act or hide what it is, is left out
// and counted; a path like that lists nothing.
func TestListRefusesBadNames(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	bad := []string{"x\xff", "x�", "a\x1b[31m", "a\nb", "evil‮txt.sh", "a​b"}
	for _, n := range bad {
		write(t, filepath.Join(home, n), "x")
	}
	write(t, filepath.Join(home, "fine.txt"), "x")
	fl, err := e.list(id, "")
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(entryNames(fl), " "); got != "fine.txt" || fl.Unnamed != len(bad) {
		t.Fatalf("listed %q, %d unnamed, want fine.txt and %d", got, fl.Unnamed, len(bad))
	}
	if err := os.Mkdir(filepath.Join(home, "d\xff"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{filepath.Join(home, "d\xff"), home + "/a\x1b[31m", "relative", "./x", "~/x", strings.Repeat("/a", 3000)} {
		if _, err := e.list(id, p); resource.CodeOf(err) != resource.ErrInvalidArgument {
			t.Fatalf("%q: %v, want invalid_argument", p, err)
		}
	}
}

// What is not a folder, or not there, says so.
func TestListOnlyFolders(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	write(t, filepath.Join(home, "a.txt"), "x")
	if _, err := e.list(id, filepath.Join(home, "a.txt")); resource.CodeOf(err) != resource.ErrUnsupported {
		t.Fatalf("a file: %v, want unsupported", err)
	}
	if _, err := e.list(id, filepath.Join(home, "none")); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("nothing: %v, want not_found", err)
	}
	if os.Geteuid() == 0 {
		return
	}
	locked := filepath.Join(home, "locked")
	if err := os.Mkdir(locked, 0o000); err != nil {
		t.Fatal(err)
	}
	if _, err := e.list(id, locked); resource.CodeOf(err) != resource.ErrPermissionDenied {
		t.Fatalf("a folder without permission: %v", err)
	}
}
