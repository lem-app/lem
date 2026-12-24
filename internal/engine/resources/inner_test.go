// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// inFront is the terminal service, with the program in front of every terminal said to be front.
type inFront struct {
	provider.TerminalProvider
	front int
}

func (p inFront) TakesFolders(ctx context.Context) bool {
	return p.TerminalProvider.(folderer).TakesFolders(ctx)
}

func (p inFront) Folder(ctx context.Context, id string) (string, string, error) {
	return p.TerminalProvider.(folderer).Folder(ctx, id)
}

func (p inFront) FolderInFront(ctx context.Context, id string) (string, string, int, error) {
	f, h, err := p.Folder(ctx, id)
	return f, h, p.front, err
}

// paneSays makes the program in front of e's terminals one whose pane in focus works in dir, or
// one that does not say when ok is false, and counts the times it is asked.
func paneSays(t *testing.T, e *env, front int, dir string, ok bool) *atomic.Int32 {
	t.Helper()
	was, wasInner := e.m.terminals, innerFolder
	t.Cleanup(func() { e.m.terminals, innerFolder = was, wasInner })
	e.m.terminals = inFront{TerminalProvider: was, front: front}
	var asked atomic.Int32
	innerFolder = func(_ context.Context, pid int, _ string) (string, bool) {
		asked.Add(1)
		if pid != front {
			t.Errorf("asked process %d, not %d", pid, front)
		}
		return dir, ok
	}
	return &asked
}

// A relative path starts in the folder of the pane in focus of a multiplexer in front; a path
// under ~/ or an absolute one does not ask it. A multiplexer that does not say, and a shell in
// front, leave the terminal's folder.
func TestReadStartsInThePaneInFront(t *testing.T) {
	e, id, home := fileEnv(t)
	pane := filepath.Join(home, "pane")
	if err := os.Mkdir(pane, 0o700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(home, "a.txt"), "terminal")
	write(t, filepath.Join(pane, "a.txt"), "pane")

	asked := paneSays(t, e, 4242, pane, true)
	for p, want := range map[string]string{"a.txt": "pane", "./a.txt": "pane", "~/a.txt": "terminal", filepath.Join(home, "a.txt"): "terminal"} {
		r, err := e.readFile(id, p, false)
		if err != nil {
			t.Fatalf("%q: %v", p, err)
		}
		if got := readAll(t, r); got != want {
			t.Fatalf("%q read %q, want %q", p, got, want)
		}
	}
	if n := asked.Load(); n != 2 {
		t.Fatalf("asked %d times for 2 relative paths", n)
	}

	paneSays(t, e, 4242, "", false)
	if r, err := e.readFile(id, "a.txt", false); err != nil || readAll(t, r) != "terminal" {
		t.Fatalf("a multiplexer that does not say: %v", err)
	}

	asked = paneSays(t, e, 0, pane, true)
	if r, err := e.readFile(id, "a.txt", false); err != nil || readAll(t, r) != "terminal" {
		t.Fatalf("a shell in front: %v", err)
	}
	if asked.Load() != 0 {
		t.Fatal("asked with a shell in front")
	}
}

// What the pane's folder is, the file in it is opened by every rule a path is: no link at the
// last step, nothing but a regular file, a name that is text, and the owner's alone.
func TestReadInThePaneKeepsTheRules(t *testing.T) {
	e, id, home := fileEnv(t)
	pane := filepath.Join(home, "pane")
	if err := os.Mkdir(pane, 0o700); err != nil {
		t.Fatal(err)
	}
	secret := filepath.Join(home, "key")
	write(t, secret, "the key")
	if err := os.Symlink(secret, filepath.Join(pane, "notes.txt")); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(filepath.Join(pane, "pipe"), 0o600); err != nil {
		t.Fatal(err)
	}
	asked := paneSays(t, e, 4242, pane, true)
	for _, p := range []string{"notes.txt", "pipe"} {
		done := make(chan error, 1)
		go func() {
			r, err := e.readFile(id, p, false)
			if err == nil {
				r.Close()
			}
			done <- err
		}()
		select {
		case err := <-done:
			if resource.CodeOf(err) != resource.ErrUnsupported {
				t.Fatalf("%q in the pane: %v, want unsupported", p, err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("reading %q blocked", p)
		}
	}

	// A guest who may type is refused before the multiplexer is asked anything.
	typist := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	write(t, filepath.Join(pane, "a.txt"), "x")
	before := asked.Load()
	_, err := e.m.openRead(context.Background(), e.guestLease(typist, shrB, trm(id), protocol.ActTerminalAttach), trm(id), "a.txt", false)
	if resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("a guest's read in the pane: %v, want not_found", err)
	}
	if asked.Load() != before {
		t.Fatal("the multiplexer was asked for a guest")
	}

	// A folder whose name is not text is no folder: the terminal's is kept.
	write(t, filepath.Join(home, "a.txt"), "terminal")
	paneSays(t, e, 4242, pane+"/\x1b[31m", true)
	if r, err := e.readFile(id, "a.txt", false); err != nil || readAll(t, r) != "terminal" {
		t.Fatalf("a pane folder that is not text: %v", err)
	}
}

// A herdr client in front of a real terminal, with a server of this user's that answers as
// herdr's: a relative path is read in the pane in focus, from the holder's word on which
// process is in front through to the file.
func TestReadInHerdrsFocusedPane(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("a process's arguments and environment are read on Linux only")
	}
	// cat with no arguments waits at the terminal, as herdr's screen does, and takes no word that
	// herdr's screen would not.
	cat, err := exec.LookPath("cat")
	if err != nil {
		t.Skip("no cat to stand in for herdr")
	}
	e, id, home := fileEnv(t)
	pane := filepath.Join(home, "pane")
	if err := os.Mkdir(pane, 0o700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(home, "a.txt"), "terminal")
	write(t, filepath.Join(pane, "a.txt"), "pane")

	// The kernel names a process for its program's file: a copy of cat named herdr is herdr.
	bin := filepath.Join(t.TempDir(), "herdr")
	src, err := os.ReadFile(cat)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin, src, 0o700); err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp("", "hd")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "herdr.sock")
	l, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			_, _ = bufio.NewReader(c).ReadString('\n')
			_, _ = io.WriteString(c, `{"id":"lem","result":{"type":"pane_current","pane":{"pane_id":"w1:p2","focused":true,"cwd":"`+pane+`"}}}`+"\n")
			c.Close()
		}
	}()

	s, _ := e.attach(id)
	defer s.Close()
	if _, err := s.Write([]byte("HERDR_SOCKET_PATH=" + sock + " " + bin + "\r")); err != nil {
		t.Fatal(err)
	}
	ff := e.m.terminals.(fronter)
	// The shell's child is in front before it execs herdr, and the kernel shows the program's
	// environment last.
	if !eventually(10*time.Second, func() bool {
		_, _, front, err := ff.FolderInFront(context.Background(), id)
		if err != nil || front == 0 {
			return false
		}
		env, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(front), "environ"))
		return err == nil && bytes.Contains(env, []byte("HERDR_SOCKET_PATH="+sock+"\x00"))
	}) {
		t.Fatal("the holder never said herdr was in front")
	}
	r, err := e.readFile(id, "a.txt", false)
	if err != nil {
		t.Fatal(err)
	}
	if got := readAll(t, r); got != "pane" {
		t.Fatalf("read %q, want the pane's", got)
	}
	// Its end leaves the shell in front, and the terminal's folder.
	if _, err := s.Write([]byte{3}); err != nil {
		t.Fatal(err)
	}
	if !eventually(10*time.Second, func() bool {
		r, err := e.readFile(id, "a.txt", false)
		return err == nil && readAll(t, r) == "terminal"
	}) {
		t.Fatal("the terminal's folder never came back")
	}
}
