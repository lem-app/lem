// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package peer

import (
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func shortDir(t *testing.T) string {
	t.Helper()
	// Short: a socket's path is limited to about a hundred bytes.
	root, err := os.MkdirTemp("", "pe")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	return root
}

// The kernel's own word on the process that connected: there while it runs, and gone once it
// has ended, though the connection is still open in another's hands.
func TestKernelHoldsTheProcess(t *testing.T) {
	sock := filepath.Join(shortDir(t), "s")
	if path := os.Getenv("LEM_TEST_DIAL"); path != "" {
		c, err := net.Dial("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = c.Read(make([]byte, 1))
		return
	}
	ln, err := Listen("test socket", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	before := now()
	cmd := exec.Command(os.Args[0], "-test.run=^TestKernelHoldsTheProcess$")
	cmd.Env = append(os.Environ(), "LEM_TEST_DIAL="+sock)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	end := func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }
	defer end()
	c, err := ln.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, pid, err := Of(c); err != nil || pid != cmd.Process.Pid {
		t.Fatalf("the peer is %d, %v, not %d", pid, err, cmd.Process.Pid)
	}
	parent, start, ok := status(cmd.Process.Pid)
	if !ok || parent != os.Getpid() || start < before || start > now() {
		t.Fatalf("status: parent %d, start %d between %d and %d, %v", parent, start, before, now(), ok)
	}
	alive, release, err := hold(c)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if alive == nil {
		t.Skip("this kernel cannot keep a peer in hand")
	}
	if !alive() {
		t.Fatal("it runs, and is said to have ended")
	}
	end()
	if alive() {
		t.Fatal("it ended, and is said to run")
	}
	if late, release, err := hold(c); err == nil {
		defer release()
		if late == nil || late() {
			t.Fatal("asked only after it ended, it is said to run")
		}
	}
}

// Another user's socket, or an engine that runs as another user.
func TestOursChecksTheEnginesUser(t *testing.T) {
	sock := filepath.Join(shortDir(t), "s")
	ln, err := Listen("test socket", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	me := os.Geteuid()
	says := func(uid int, err error) func(*net.UnixConn) (int, error) {
		return func(*net.UnixConn) (int, error) { return uid, err }
	}
	if !Ours("test socket", c.(*net.UnixConn), sock, me, User) || Ours("test socket", c.(*net.UnixConn), sock, me+1, says(me+1, nil)) ||
		Ours("test socket", c.(*net.UnixConn), sock, me, says(me+1, nil)) || Ours("test socket", c.(*net.UnixConn), sock, me, says(me, net.ErrClosed)) {
		t.Fatal("whose the engine is, is not looked at")
	}
	uid, _, err := Of(c.(*net.UnixConn))
	if err != nil || uid != me {
		t.Fatalf("the engine's user: %d, %v", uid, err)
	}
}

// A directory others may enter is not listened in, and the socket is this user's alone.
func TestListenIsForThisUserAlone(t *testing.T) {
	dir := shortDir(t)
	sock := filepath.Join(dir, "run", "s")
	ln, err := Listen("test socket", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	for path, want := range map[string]os.FileMode{filepath.Dir(sock): 0o700, sock: 0o600} {
		if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != want {
			t.Errorf("%s: %v, %v", path, fi, err)
		}
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if ln, err := Listen("test socket", filepath.Join(dir, "s")); err == nil {
		_ = ln.Close()
		t.Fatal("listens in a directory open to others")
	}
}

func TestTheUserIsKnownAfterTheEndHasClosed(t *testing.T) {
	ln, err := Listen("test socket", filepath.Join(shortDir(t), "s"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	c, err := net.Dial("unix", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
	ours, err := ln.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	defer ours.Close()
	if uid, err := User(ours); err != nil || uid != os.Geteuid() {
		t.Errorf("user %d, %v", uid, err)
	}
}

func TestGoneIsNotSaidOfAnEndThatStillListens(t *testing.T) {
	ln, err := Listen("test socket", filepath.Join(shortDir(t), "s"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	pair := func() (ours, theirs *net.UnixConn) {
		c, err := net.Dial("unix", ln.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		if ours, err = ln.AcceptUnix(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = ours.Close(); _ = c.Close() })
		return ours, c.(*net.UnixConn)
	}
	ours, theirs := pair()
	gone := make(chan struct{})
	stop, err := Gone(ours, func() { close(gone) })
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	if _, err := theirs.Write([]byte("its last")); err != nil {
		t.Fatal(err)
	}
	_ = theirs.CloseWrite()
	// It takes no byte, and keeps no other read from it.
	if b, err := io.ReadAll(ours); err != nil || string(b) != "its last" {
		t.Fatalf("%q, %v", b, err)
	}
	if Closed(ours) {
		t.Fatal("closed, and it still listens")
	}
	select {
	case <-gone:
		t.Fatal("gone, and it still listens")
	case <-time.After(200 * time.Millisecond):
	}
	_ = theirs.Close()
	select {
	case <-gone:
	case <-time.After(20 * time.Second):
		t.Fatal("closed, and not gone")
	}

	ours, theirs = pair()
	stop, err = Gone(ours, func() { t.Error("called after stop") })
	if err != nil {
		t.Fatal(err)
	}
	stop()
	_ = theirs.Close()
	if _, _ = io.ReadAll(ours); !Closed(ours) {
		t.Fatal("a read has come to its end, and it is not closed")
	}
}

func TestBrokenIsSaidOfAResetAndOfNoEnd(t *testing.T) {
	ln, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	for name, end := range map[string]struct{ theirs, ours bool }{
		"theirs has ended": {theirs: true},
		"ours has ended":   {ours: true},
		"both have ended":  {theirs: true, ours: true},
	} {
		t.Run(name, func(t *testing.T) {
			c, err := net.Dial("tcp4", ln.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			ours, err := ln.AcceptTCP()
			if err != nil {
				t.Fatal(err)
			}
			defer ours.Close()
			theirs := c.(*net.TCPConn)
			gone := make(chan struct{})
			stop, err := Broken(ours, func() { close(gone) })
			if err != nil {
				t.Fatal(err)
			}
			defer stop()
			ends := func(from, to *net.TCPConn) {
				_ = from.CloseWrite()
				if _, err := io.ReadAll(to); err != nil {
					t.Fatal(err)
				}
			}
			if end.theirs {
				ends(theirs, ours)
			}
			if end.ours {
				ends(ours, theirs)
			}
			select {
			case <-gone:
				t.Fatal("broken, and nothing broke it")
			case <-time.After(200 * time.Millisecond):
			}
			if end.theirs && end.ours {
				return // nothing is left to reset
			}
			_ = theirs.SetLinger(0)
			_ = theirs.Close()
			select {
			case <-gone:
			case <-time.After(20 * time.Second):
				t.Fatal("reset, and not broken")
			}
		})
	}
}
