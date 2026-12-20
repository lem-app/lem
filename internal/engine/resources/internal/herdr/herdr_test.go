// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build linux

package herdr

import (
	"bufio"
	"context"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// fakeServer listens on a socket as a herdr server does and answers each request line with what
// answer returns: nothing, when it returns "", and the connection is kept until the test ends.
func fakeServer(t *testing.T, answer func(req string) string) string {
	t.Helper()
	// Short: a socket's path is limited to about a hundred bytes.
	dir, err := os.MkdirTemp("", "hd")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "herdr.sock")
	l, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				req, err := bufio.NewReader(c).ReadString('\n')
				if err != nil {
					return
				}
				a := answer(req)
				if a == "" {
					// Hold the line open without answering.
					time.Sleep(5 * time.Second)
					return
				}
				_, _ = c.Write([]byte(a))
			}()
		}
	}()
	return sock
}

func paneAnswer(fields string) string {
	return `{"id":"lem","result":{"type":"pane_current","pane":{"pane_id":"w1:p2","terminal_id":"t2","workspace_id":"w1","tab_id":"w1:t1","agent_status":"unknown","revision":3,` + fields + `}}}` + "\n"
}

// The focused pane's folder is asked for with pane.current and no caller, and the folder of the
// process in front of the pane is taken before the pane's own.
func TestAskGivesTheFocusedPanesFolder(t *testing.T) {
	var got atomic.Value
	sock := fakeServer(t, func(req string) string {
		got.Store(req)
		return paneAnswer(`"focused":true,"cwd":"/work/repo","foreground_cwd":"/work/repo/sub"`)
	})
	dir, ok := ask(context.Background(), sock)
	if !ok || dir != "/work/repo/sub" {
		t.Fatalf("got %q, %v", dir, ok)
	}
	if got.Load() != request {
		t.Fatalf("asked %q", got.Load())
	}
	sock = fakeServer(t, func(string) string {
		return paneAnswer(`"focused":true,"cwd":"/work/repo","foreground_cwd":null`)
	})
	if dir, ok := ask(context.Background(), sock); !ok || dir != "/work/repo" {
		t.Fatalf("without a foreground folder: %q, %v", dir, ok)
	}
}

// A server that does not answer in time is given up on within Wait.
func TestAskGivesUpOnASilentServer(t *testing.T) {
	sock := fakeServer(t, func(string) string { return "" })
	start := time.Now()
	if dir, ok := ask(context.Background(), sock); ok {
		t.Fatalf("got %q", dir)
	}
	if took := time.Since(start); took > Wait+time.Second {
		t.Fatalf("took %v", took)
	}
}

// A socket file nobody listens on, one that is not there, and a file that is no socket.
func TestAskWithoutAServer(t *testing.T) {
	dir, err := os.MkdirTemp("", "hd")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "herdr.sock")
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: sock, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	l.SetUnlinkOnClose(false)
	l.Close()
	if _, err := os.Lstat(sock); err != nil {
		t.Fatal("the socket file is gone:", err)
	}
	if d, ok := ask(context.Background(), sock); ok {
		t.Fatalf("refused connection: %q", d)
	}
	if d, ok := ask(context.Background(), filepath.Join(dir, "none.sock")); ok {
		t.Fatalf("no socket: %q", d)
	}
	// A link to a live socket of this user's is no socket: what a link names can change.
	live := fakeServer(t, func(string) string { return paneAnswer(`"focused":true,"cwd":"/work"`) })
	link := filepath.Join(dir, "link.sock")
	if err := os.Symlink(live, link); err != nil {
		t.Fatal(err)
	}
	if d, ok := ask(context.Background(), live); !ok || d != "/work" {
		t.Fatalf("the live socket itself: %q, %v", d, ok)
	}
	if d, ok := ask(context.Background(), link); ok {
		t.Fatalf("a link to a socket: %q", d)
	}
	plain := filepath.Join(dir, "plain.sock")
	if err := os.WriteFile(plain, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if d, ok := ask(context.Background(), plain); ok {
		t.Fatalf("a plain file: %q", d)
	}
}

// A socket of another user's is not spoken to: herdr's server of another user would answer for
// panes that are not this user's. The test is run as one user, so the engine's user is played
// as another.
func TestAskOnlyTheUsersOwnServer(t *testing.T) {
	var asked atomic.Bool
	sock := fakeServer(t, func(string) string {
		asked.Store(true)
		return paneAnswer(`"focused":true,"cwd":"/work"`)
	})
	was := euid
	defer func() { euid = was }()
	euid = func() int { return was() + 1 }
	if d, ok := ask(context.Background(), sock); ok || asked.Load() {
		t.Fatalf("another user's socket answered %q (asked %v)", d, asked.Load())
	}
}

// The peer's user is checked on the connection itself, not only on the file: a socket file of
// this user's on which another user's process listens is not spoken to.
func TestAskChecksTheListenersUser(t *testing.T) {
	var asked atomic.Bool
	sock := fakeServer(t, func(string) string {
		asked.Store(true)
		return paneAnswer(`"focused":true,"cwd":"/work"`)
	})
	was := euid
	defer func() { euid = was }()
	calls := 0
	euid = func() int {
		calls++
		if calls == 1 {
			// The file's check passes.
			return was()
		}
		return was() + 1
	}
	if d, ok := ask(context.Background(), sock); ok || asked.Load() {
		t.Fatalf("another user's listener answered %q (asked %v)", d, asked.Load())
	}
}

// Anything but the answer herdr 0.8 gives is no folder.
func TestAskTakesOnlyAWellFormedAnswer(t *testing.T) {
	long := paneAnswer(`"focused":true,"cwd":"/work","label":"` + strings.Repeat("x", maxAnswer) + `"`)
	for name, a := range map[string]string{
		"over the size":         long,
		"not JSON":              "hello\n",
		"an error":              `{"id":"lem","error":{"code":"pane_not_found","message":"pane not found"}}` + "\n",
		"another id":            strings.Replace(paneAnswer(`"focused":true,"cwd":"/work"`), `"id":"lem"`, `"id":"x"`, 1),
		"another type":          strings.Replace(paneAnswer(`"focused":true,"cwd":"/work"`), "pane_current", "pane_info", 1),
		"not the focused pane":  paneAnswer(`"focused":false,"cwd":"/work"`),
		"no folder":             paneAnswer(`"focused":true`),
		"a relative folder":     paneAnswer(`"focused":true,"cwd":"work"`),
		"an unclean folder":     paneAnswer(`"focused":true,"cwd":"/work/../etc"`),
		"a folder not text":     paneAnswer(`"focused":true,"cwd":"/work/\ufffd"`),
		"a NUL in the folder":   paneAnswer(`"focused":true,"cwd":"/work\u0000x"`),
		"a folder not a string": paneAnswer(`"focused":true,"cwd":7`),
		"no line's end":         strings.TrimSuffix(paneAnswer(`"focused":true,"cwd":"/work"`), "\n"),
	} {
		sock := fakeServer(t, func(string) string { return a })
		if d, ok := ask(context.Background(), sock); ok {
			t.Errorf("%s: took %q", name, d)
		}
	}
	// The answer under the limit, as a control for the one over it.
	short := paneAnswer(`"focused":true,"cwd":"/work","label":"` + strings.Repeat("x", maxAnswer-300) + `"`)
	sock := fakeServer(t, func(string) string { return short })
	if d, ok := ask(context.Background(), sock); !ok || d != "/work" {
		t.Fatalf("an answer under the limit: %q, %v", d, ok)
	}
}

// The socket is found as herdr finds it.
func TestSocketPathAsHerdrFindsIt(t *testing.T) {
	home := "/home/u"
	for _, c := range []struct {
		argv, env []string
		want      string
	}{
		{[]string{"herdr"}, nil, "/home/u/.config/herdr/herdr.sock"},
		{[]string{"herdr"}, []string{"HOME=/home/v"}, "/home/v/.config/herdr/herdr.sock"},
		{[]string{"herdr"}, []string{"XDG_CONFIG_HOME=/cfg"}, "/cfg/herdr/herdr.sock"},
		{[]string{"herdr", "--session", "work"}, nil, "/home/u/.config/herdr/sessions/work/herdr.sock"},
		{[]string{"herdr", "--session=work"}, []string{"HERDR_SOCKET_PATH=/s/h.sock"}, "/home/u/.config/herdr/sessions/work/herdr.sock"},
		{[]string{"herdr", "session", "attach", "work"}, nil, "/home/u/.config/herdr/sessions/work/herdr.sock"},
		{[]string{"herdr", "--session", "default"}, nil, "/home/u/.config/herdr/herdr.sock"},
		{[]string{"herdr"}, []string{"HERDR_SOCKET_PATH=/s/h.sock", "HERDR_SESSION=work"}, "/s/h.sock"},
		{[]string{"herdr"}, []string{"HERDR_SESSION=work"}, "/home/u/.config/herdr/sessions/work/herdr.sock"},
		{[]string{"herdr"}, []string{"HERDR_SESSION=../x"}, "/home/u/.config/herdr/herdr.sock"},
		{[]string{"herdr", "--", "--session", "x"}, nil, ""},
		{[]string{"herdr", "pane", "list"}, nil, ""},
		{[]string{"herdr", "agent", "wait", "--session", "work"}, nil, ""},
		{[]string{"herdr", "--session", "work", "status"}, nil, ""},
		{[]string{"herdr", "session", "attach", "work", "x"}, nil, ""},
		{[]string{"herdr", "--remote", "box"}, nil, ""},
		{[]string{"herdr", "--session", "../x"}, nil, ""},
		{[]string{"herdr", "session", "attach"}, nil, ""},
		{[]string{"herdr"}, []string{"HERDR_SOCKET_PATH=rel.sock"}, ""},
		{[]string{"herdr"}, []string{"XDG_CONFIG_HOME=rel"}, ""},
	} {
		got, ok := socketPath(c.argv, c.env, home)
		if c.want == "" && ok || c.want != "" && got != c.want {
			t.Errorf("%q %q: %q, %v", c.argv, c.env, got, ok)
		}
	}
}

// Folder asks only a process the kernel names herdr, at the socket its own arguments and
// environment lead to.
func TestFolderOfAHerdrClient(t *testing.T) {
	sock := fakeServer(t, func(string) string {
		return paneAnswer(`"focused":true,"cwd":"/work/pane"`)
	})
	fakeProc(t)
	root := procRoot
	plant := func(pid int, comm string, argv, env []string) {
		d := filepath.Join(root, strconv.Itoa(pid))
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
		for name, body := range map[string]string{
			"comm":    comm + "\n",
			"cmdline": strings.Join(argv, "\x00") + "\x00",
			"environ": strings.Join(env, "\x00") + "\x00",
		} {
			if err := os.WriteFile(filepath.Join(d, name), []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	plant(100, "herdr", []string{"herdr"}, []string{"HERDR_SOCKET_PATH=" + sock})
	plant(101, "bash", []string{"herdr"}, []string{"HERDR_SOCKET_PATH=" + sock})
	// Over the limit, with a socket that would answer: the limit alone refuses it.
	plant(102, "herdr", []string{"herdr"}, []string{"HERDR_SOCKET_PATH=" + sock, "PAD=" + strings.Repeat("x", maxProcText)})
	if d, ok := Folder(context.Background(), 100, "/home/u"); !ok || d != "/work/pane" {
		t.Fatalf("herdr: %q, %v", d, ok)
	}
	for _, pid := range []int{101, 102, 103, 1, 0} {
		if d, ok := Folder(context.Background(), pid, "/home/u"); ok {
			t.Errorf("process %d: %q", pid, d)
		}
	}
	// What a process's file holds is split on NULs.
	if got, ok := procText(100, "environ"); !ok || !reflect.DeepEqual(got, []string{"HERDR_SOCKET_PATH=" + sock}) {
		t.Fatalf("environ: %q", got)
	}
}

// Reading a process's arguments that never ends does not hold the click past Wait.
func TestFolderGivesUpOnAStuckRead(t *testing.T) {
	stuck, returned := make(chan struct{}), make(chan struct{})
	was := readProc
	readProc = func(int, string, int) ([]byte, bool) {
		defer close(returned)
		<-stuck
		return nil, false
	}
	start := time.Now()
	d, ok := Folder(context.Background(), 100, "/home/u")
	took := time.Since(start)
	// The read left behind ends before the reader is put back, which it was reading.
	close(stuck)
	<-returned
	readProc = was
	if ok {
		t.Fatalf("got %q", d)
	}
	if took > Wait+time.Second {
		t.Fatalf("took %v", took)
	}
}
