// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package peer

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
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
	says := func(uid int, err error) func(*net.UnixConn) (int, int, error) {
		return func(*net.UnixConn) (int, int, error) { return uid, 1, err }
	}
	if !Ours("test socket", c.(*net.UnixConn), sock, me, Of) || Ours("test socket", c.(*net.UnixConn), sock, me+1, says(me+1, nil)) ||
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
