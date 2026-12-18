// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

func (e *env) readFile(id, path string, whole bool) (*FileRead, error) {
	e.t.Helper()
	return e.m.openRead(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), path, whole)
}

func readAll(t *testing.T, r *FileRead) string {
	t.Helper()
	defer r.Close()
	b, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func write(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// A path relative to the terminal's folder, one under ~/ and an absolute one each read the file
// they name, as the text names it.
func TestReadNamesAsTheTerminalDoes(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	if err := os.MkdirAll(filepath.Join(home, "src"), 0o700); err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(home, "src", "app.ts")
	write(t, want, "export {}\n")
	for _, p := range []string{"src/app.ts", "./src/app.ts", "~/src/app.ts", want, "src/../src/app.ts"} {
		r, err := e.readFile(id, p, false)
		if err != nil {
			t.Fatalf("%q: %v", p, err)
		}
		if r.Path != want || r.Home != home || r.Size != 10 || !r.Bytes {
			t.Fatalf("%q opened %q in %q, %d bytes, bytes %v", p, r.Path, r.Home, r.Size, r.Bytes)
		}
		if got := readAll(t, r); got != "export {}\n" {
			t.Fatalf("%q read %q", p, got)
		}
	}
	if _, err := e.readFile(id, "src/none.ts", false); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("a file that is not there: %v", err)
	}
}

// A link as the last step is refused, whatever it points at: the name shown is the file's own.
// Links in the folders on the way are followed.
func TestReadFollowsNoLinkAtTheEnd(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	secret := filepath.Join(home, "key")
	write(t, secret, "the key")
	if err := os.Symlink(secret, filepath.Join(home, "notes.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := e.readFile(id, "notes.txt", false); resource.CodeOf(err) != resource.ErrUnsupported {
		t.Fatalf("a link at the end: %v", err)
	}
	if _, err := e.readFile(id, filepath.Join(home, "notes.txt"), true); resource.CodeOf(err) != resource.ErrUnsupported {
		t.Fatalf("a link at the end, downloaded: %v", err)
	}
	real := filepath.Join(home, "real")
	if err := os.Mkdir(real, 0o700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(real, "a.txt"), "through")
	if err := os.Symlink(real, filepath.Join(home, "via")); err != nil {
		t.Fatal(err)
	}
	r, err := e.readFile(id, "via/a.txt", false)
	if err != nil {
		t.Fatalf("a link on the way: %v", err)
	}
	if got := readAll(t, r); got != "through" {
		t.Fatalf("read %q", got)
	}
}

// The path given back is the file that was read, links on the way resolved: a folder linked to
// one of keys shows as that folder, not under the name that was printed.
func TestReadSaysTheFileItRead(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	ssh := filepath.Join(home, ".ssh")
	if err := os.Mkdir(ssh, 0o700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(ssh, "id_ed25519"), "the key")
	if err := os.Symlink(ssh, filepath.Join(home, "docs")); err != nil {
		t.Fatal(err)
	}
	r, err := e.readFile(id, "./docs/id_ed25519", false)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	if want := filepath.Join(ssh, "id_ed25519"); r.Path != want {
		t.Fatalf("the read says it is %q, want %q", r.Path, want)
	}
}

// Only a regular file: a FIFO is refused at once, never opened to wait for a writer; a device, a
// folder and a socket alike.
func TestReadOnlyRegularFiles(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	fifo := filepath.Join(home, "pipe")
	if err := unix.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(home, "s")
	if fd, err := unix.Socket(unix.AF_UNIX, unix.SOCK_STREAM, 0); err == nil {
		_ = unix.Bind(fd, &unix.SockaddrUnix{Name: sock})
		defer unix.Close(fd)
	}
	for _, p := range []string{fifo, "/dev/zero", "/dev/null", home, sock} {
		if _, err := os.Lstat(p); err != nil {
			continue
		}
		done := make(chan error, 1)
		go func() {
			r, err := e.readFile(id, p, true)
			if err == nil {
				r.Close()
			}
			done <- err
		}()
		select {
		case err := <-done:
			if resource.CodeOf(err) != resource.ErrUnsupported {
				t.Fatalf("%q: %v, want unsupported", p, err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("reading %q blocked", p)
		}
	}
}

// Over MaxViewSize a file is not shown: its size comes and no byte; a download takes it whole.
func TestReadHugeFileIsDownloadOnly(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	big := filepath.Join(home, "big.log")
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(MaxViewSize + 1); err != nil {
		t.Fatal(err)
	}
	f.Close()
	r, err := e.readFile(id, "big.log", false)
	if err != nil {
		t.Fatal(err)
	}
	if r.Size != MaxViewSize+1 || r.Bytes {
		t.Fatalf("size %d, bytes %v", r.Size, r.Bytes)
	}
	if got := readAll(t, r); got != "" {
		t.Fatalf("a file too big to show sent %d bytes", len(got))
	}
	r, err = e.readFile(id, "big.log", true)
	if err != nil {
		t.Fatal(err)
	}
	if !r.Bytes || len(readAll(t, r)) != MaxViewSize+1 {
		t.Fatal("a download did not take the whole file")
	}
}

// A file that grows while it is read is read to the size it had when opened.
func TestReadStopsAtTheSizeAtOpen(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	log := filepath.Join(home, "grow.log")
	write(t, log, "first\n")
	r, err := e.readFile(id, "grow.log", true)
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(log, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(strings.Repeat("more\n", 10000)); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if got := readAll(t, r); got != "first\n" {
		t.Fatalf("read %d bytes of a file that grew, want the 6 it had", len(got))
	}
}

// A path that is not text, or has a character that would act or hide what it is, reads nothing.
func TestReadRefusesBadNames(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	for _, n := range []string{"x\xff", "x\ufffd", "a\x1b[31m", "a\nb", "evil\u202etxt.sh", "a\u200bb", "a\x00b"} {
		write(t, filepath.Join(home, strings.ReplaceAll(n, "\x00", "")), "x")
	}
	for _, p := range []string{"", "x\xff", "x\ufffd", "a\x1b[31m", "a\nb", "evil\u202etxt.sh", "a\u200bb", "a\x00b", strings.Repeat("a/", 3000)} {
		if _, err := e.readFile(id, p, false); resource.CodeOf(err) != resource.ErrInvalidArgument {
			t.Fatalf("%q: %v, want invalid_argument", p, err)
		}
	}
}

// No permission to read is said as such.
func TestReadWithoutPermission(t *testing.T) {
	parallel(t)
	if os.Geteuid() == 0 {
		t.Skip("root reads every file")
	}
	e, id, home := fileEnv(t)
	p := filepath.Join(home, "locked")
	if err := os.WriteFile(p, []byte("x"), 0o000); err != nil {
		t.Fatal(err)
	}
	if _, err := e.readFile(id, "locked", false); resource.CodeOf(err) != resource.ErrPermissionDenied {
		t.Fatalf("a file without permission: %v", err)
	}
}

// Reads are the owner's: a guest who may type is refused as if the terminal did not exist.
func TestGuestReadsNoFile(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	write(t, filepath.Join(home, "a.txt"), "x")
	typist := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	for _, p := range []string{"a.txt", filepath.Join(home, "a.txt")} {
		_, err := e.m.openRead(context.Background(), e.guestLease(typist, shrB, trm(id), protocol.ActTerminalAttach), trm(id), p, false)
		if resource.CodeOf(err) != resource.ErrNotFound {
			t.Fatalf("a guest's read of %q: %v, want not_found", p, err)
		}
	}
}

// A connection that ends takes its reads with it.
func TestReadEndsWithTheConnection(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	write(t, filepath.Join(home, "a.txt"), "x")
	l := e.lease(trm(id), protocol.ActTerminalAttach)
	r, err := e.m.openRead(context.Background(), l, trm(id), "a.txt", false)
	if err != nil {
		t.Fatal(err)
	}
	l.end()
	select {
	case <-r.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the read outlived its connection")
	}
}
