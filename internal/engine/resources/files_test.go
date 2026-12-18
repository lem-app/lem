// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

func TestSafeNameTakesWhatCouldActOrMislead(t *testing.T) {
	long := strings.Repeat("é", 150) + ".png"
	for in, want := range map[string]string{
		"shot.png":                      "shot.png",
		"-rf":                           "rf",
		"--help.txt":                    "help.txt",
		" - -x":                         "x",
		"a\x1b[31mred\x07.txt":          "a[31mred.txt",
		"line\nbreak\r.txt":             "linebreak.txt",
		"nul\x00.txt":                   "nul.txt",
		"c1\u0085\u009b.txt":            "c1.txt",
		"evil\u202egnp.exe":             "evilgnp.exe",
		"zero\u200bwidth":               "zerowidth",
		"sep\u2028arator":               "separator",
		"../../.ssh/authorized":         ".._.._.ssh_authorized",
		"/etc/passwd":                   "_etc_passwd",
		"..":                            "file",
		".":                             "file",
		"":                              "file",
		"\x1b\x00-":                     "file",
		".env":                          ".env",
		"bad\xffutf8.txt":               "badutf8.txt",
		"trailing ":                     "trailing",
		"spaces in name (1).pdf":        "spaces in name (1).pdf",
		"日本語のファイル.txt":                  "日本語のファイル.txt",
		strings.Repeat("a", 300):        strings.Repeat("a", maxNameBytes),
		long:                            strings.Repeat("é", 98) + ".png",
		"x." + strings.Repeat("y", 299): "x." + strings.Repeat("y", maxNameBytes-2),
	} {
		if got := SafeName(in); got != want {
			t.Errorf("SafeName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestCandidateNames(t *testing.T) {
	for _, c := range []struct {
		name string
		n    int
		want string
	}{{"a.png", 1, "a.png"}, {"a.png", 2, "a-2.png"}, {".env", 3, ".env-3"}, {"noext", 2, "noext-2"}, {"a.tar.gz", 2, "a.tar-2.gz"}} {
		if got := candidate(c.name, c.n); got != c.want {
			t.Errorf("candidate(%q, %d) = %q, want %q", c.name, c.n, got, c.want)
		}
	}
}

// fileEnv is a terminal whose shell works in the holder's home, and that home's real path.
func fileEnv(t *testing.T) (*env, string, string) {
	t.Helper()
	e := newEnv(t)
	id := e.createTerminal("files")
	home, err := filepath.EvalSymlinks(e.hold.home)
	if err != nil {
		t.Fatal(err)
	}
	return e, id, home
}

func (e *env) put(id string, into FileInto, name, body string) (string, error) {
	e.t.Helper()
	w, err := e.m.openFile(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), into, name, int64(len(body)))
	if err != nil {
		return "", err
	}
	if err := w.Write([]byte(body)); err != nil {
		return "", err
	}
	return w.Commit()
}

func names(t *testing.T, dir string) []string {
	t.Helper()
	ents, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range ents {
		out = append(out, e.Name())
	}
	return out
}

func read(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// A dropped file lands in the folder the terminal is in, under a name that can neither act as
// an option nor climb out of the folder, and runs as nothing.
func TestDroppedFileLandsInTheTerminalsFolderUnderASafeName(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	path, err := e.put(id, IntoHere, "-rf \x1b[31m../../x\n.txt", "hello")
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(home, "rf [31m.._.._x.txt"); path != want {
		t.Fatalf("landed at %q, want %q", path, want)
	}
	if read(t, path) != "hello" {
		t.Fatal("the file's bytes are not what was sent")
	}
	fi, err := os.Lstat(path)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 != 0 {
		t.Fatalf("the file is %v, %v: a regular file without an execute bit was wanted", fi.Mode(), err)
	}
	if got := names(t, home); !slices.Equal(got, []string{"rf [31m.._.._x.txt"}) {
		t.Fatalf("the folder holds %q", got)
	}
}

// After a cd the next file goes where the shell now is.
func TestDroppedFileFollowsTheTerminalsFolder(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	sub := filepath.Join(home, "sub dir")
	if err := os.Mkdir(sub, 0o700); err != nil {
		t.Fatal(err)
	}
	s, _ := e.attach(id)
	defer s.Close()
	if _, err := s.Write([]byte("cd 'sub dir'\r")); err != nil {
		t.Fatal(err)
	}
	p := e.m.terminals.(folderer)
	if !eventually(10*time.Second, func() bool {
		f, _, err := p.Folder(context.Background(), id)
		return err == nil && f == sub
	}) {
		t.Fatal("the terminal's folder never became the one it went to")
	}
	path, err := e.put(id, IntoHere, "a.txt", "x")
	if err != nil || path != filepath.Join(sub, "a.txt") {
		t.Fatalf("landed at %q (%v)", path, err)
	}
}

// A folder whose name is not UTF-8 would reach the engine with U+FFFD in it, naming another
// folder: nothing is written, there or in that other one.
func TestDroppedFileRefusedInAFolderNotNamedInText(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	bad, twin := filepath.Join(home, "x\xff"), filepath.Join(home, "x\ufffd")
	for _, d := range []string{bad, twin} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	s, _ := e.attach(id)
	defer s.Close()
	if _, err := s.Write([]byte("cd \"$(printf 'x\\377')\"\r")); err != nil {
		t.Fatal(err)
	}
	p := e.m.terminals.(folderer)
	if !eventually(10*time.Second, func() bool {
		f, _, err := p.Folder(context.Background(), id)
		return err != nil || f != home
	}) {
		t.Fatal("the shell never left its home")
	}
	if path, err := e.put(id, IntoHere, "a.txt", "x"); err == nil {
		t.Fatalf("a file was written at %q", path)
	}
	for _, d := range []string{bad, twin} {
		if got := names(t, d); len(got) != 0 {
			t.Fatalf("%q holds %q", d, got)
		}
	}
}

// A name already taken is never written over: the file gets the next free one.
func TestDroppedFileNeverOverwrites(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	mine := filepath.Join(home, "a.txt")
	if err := os.WriteFile(mine, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	for i, want := range []string{"a-2.txt", "a-3.txt"} {
		path, err := e.put(id, IntoHere, "a.txt", "theirs")
		if err != nil || path != filepath.Join(home, want) {
			t.Fatalf("upload %d landed at %q (%v), want %s", i, path, err, want)
		}
	}
	if read(t, mine) != "mine" {
		t.Fatal("an existing file was written over")
	}
}

// A link planted under the name a file would take is not followed: neither one to a file
// that exists, which would be written over, nor one to where nothing is yet, which would be
// made. A folder that is itself a link is not written in either.
func TestDroppedFileFollowsNoLink(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	outside := t.TempDir()
	existing := filepath.Join(outside, "existing")
	if err := os.WriteFile(existing, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(existing, filepath.Join(home, "b.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "made"), filepath.Join(home, "c.txt")); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"b.txt": "b-2.txt", "c.txt": "c-2.txt"} {
		path, err := e.put(id, IntoHere, name, "planted")
		if err != nil || path != filepath.Join(home, want) {
			t.Fatalf("%s landed at %q (%v), want %s", name, path, err, want)
		}
	}
	if read(t, existing) != "keep" {
		t.Fatal("a link was followed to a file outside the folder")
	}
	if got := names(t, outside); !slices.Equal(got, []string{"existing"}) {
		t.Fatalf("a link was followed out of the folder: it holds %q", got)
	}
	if _, err := openFolder(filepath.Join(home, "b.txt")); err == nil {
		t.Fatal("a link was opened as a folder")
	}
}

// The folder of pasted pictures is made for the user alone, and a link planted where it would
// be is not followed.
func TestPastedPictureGoesToLemsFolderAndNoLinkIsFollowed(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	path, err := e.put(id, IntoPaste, "image.PNG", "png")
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, PasteFolder)
	if filepath.Dir(path) != dir || !strings.HasPrefix(filepath.Base(path), pastePrefix) || filepath.Ext(path) != ".png" {
		t.Fatalf("pasted to %q", path)
	}
	for _, p := range []string{path, dir, filepath.Dir(dir)} {
		fi, err := os.Lstat(p)
		if err != nil || fi.Mode().Perm()&0o077 != 0 || fi.Mode().Perm()&0o111 != 0 && !fi.IsDir() {
			t.Fatalf("%s is %v (%v): the user's alone, without an execute bit, was wanted", p, fi.Mode(), err)
		}
	}

	e2, id2, home2 := fileEnv(t)
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(home2, ".lem")); err != nil {
		t.Fatal(err)
	}
	if _, err := e2.put(id2, IntoPaste, "image.png", "png"); err == nil {
		t.Fatal("a paste went through a planted link")
	}
	if got := names(t, outside); len(got) != 0 {
		t.Fatalf("a link was followed: the folder it names holds %q", got)
	}
}

// Pictures pasted more than a week ago are deleted at the next paste; nothing of the user's
// in the folder is touched, however old.
func TestPastedPicturesAgeOut(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	if _, err := e.put(id, IntoPaste, "image.png", "first"); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, PasteFolder)
	old := e.m.cfg.Now().Add(-8 * 24 * time.Hour)
	for name, body := range map[string]string{"paste-20200101-000000.png": "old", "mine.png": "user's", ".lem-00.part": "cut"} {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, old, old); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := e.put(id, IntoPaste, "image.png", "second"); err != nil {
		t.Fatal(err)
	}
	got := names(t, dir)
	if slices.Contains(got, "paste-20200101-000000.png") || slices.Contains(got, ".lem-00.part") || !slices.Contains(got, "mine.png") {
		t.Fatalf("after the sweep the folder holds %q", got)
	}
}

// A write that does not come whole leaves nothing behind: one stopped, one short of its size,
// one past it, and one whose connection ended.
func TestFileCutShortLeavesNothing(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	open := func(l *fakeLease, size int64) *FileWrite {
		t.Helper()
		w, err := e.m.openFile(context.Background(), l, trm(id), IntoHere, "cut.bin", size)
		if err != nil {
			t.Fatal(err)
		}
		if err := w.Write([]byte("abc")); err != nil {
			t.Fatal(err)
		}
		if got := names(t, home); len(got) != 1 || !strings.HasPrefix(got[0], partPrefix) {
			t.Fatalf("while it is written the folder holds %q, want one temporary file", got)
		}
		return w
	}
	empty := func(what string) {
		t.Helper()
		if !eventually(5*time.Second, func() bool { return len(names(t, home)) == 0 }) {
			t.Fatalf("%s: the folder holds %q", what, names(t, home))
		}
	}
	lease := func() *fakeLease { return e.lease(trm(id), protocol.ActTerminalAttach) }

	open(lease(), 5).Abort()
	empty("stopped")

	if _, err := open(lease(), 5).Commit(); err == nil {
		t.Fatal("a file short of its size was given its name")
	}
	empty("short")

	w := open(lease(), 5)
	if err := w.Write([]byte("def")); err == nil {
		t.Fatal("more than the size said was written")
	}
	if _, err := w.Commit(); err == nil {
		t.Fatal("a file past its size was given its name")
	}
	empty("past its size")

	l := lease()
	w = open(l, 5)
	l.end()
	empty("connection ended")
	if _, err := w.Commit(); err == nil {
		t.Fatal("a write was committed after its connection ended")
	}
	empty("committed after the end")
}

// Files are the owner's: a guest who may type is refused as if the terminal did not exist, and
// is not told its terminal takes them.
func TestGuestPutsNoFile(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	typist := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	for _, into := range []FileInto{IntoHere, IntoPaste} {
		_, err := e.m.openFile(context.Background(), e.guestLease(typist, shrB, trm(id), protocol.ActTerminalAttach), trm(id), into, "g.txt", 1)
		if resource.CodeOf(err) != resource.ErrNotFound {
			t.Fatalf("a guest's %s: %v, want not_found", into, err)
		}
	}
	if _, _, err := e.m.terminalFolder(context.Background(), e.guestLease(typist, shrB, trm(id), protocol.ActTerminalAttach), trm(id)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("a guest was told the terminal's folder: %v", err)
	}
	if got := names(t, home); len(got) != 0 {
		t.Fatalf("a guest wrote %q", got)
	}
	if g := e.guestAttach(id, shrB, typist, provider.AttachControl); g.CarriesFiles() {
		t.Fatal("a guest's attachment says it takes files")
	}
	if s, _ := e.attach(id); !s.CarriesFiles() {
		t.Fatal("the owner's typing attachment does not say it takes files")
	}
}

func TestFileOverTheLimitIsRefused(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	_, err := e.m.openFile(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), IntoHere, "big", MaxFileSize+1)
	if resource.CodeOf(err) != resource.ErrTooLarge {
		t.Fatalf("over 1 GB: %v", err)
	}
	if got := names(t, home); len(got) != 0 {
		t.Fatalf("the folder holds %q", got)
	}
}
