// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build linux

package herdr

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// inPane starts a process that leads a session of its own, as a pane's shell does, with env, and
// returns once it runs its program. Start returns as soon as exec lets go of the parent, before the
// kernel has laid out the new program's environment: read then, /proc/<pid>/environ is empty. The
// process echoing a line back is past that.
func inPane(t *testing.T, env ...string) int {
	t.Helper()
	return started(t, "cat", env...)
}

func started(t *testing.T, bin string, env ...string) int {
	t.Helper()
	cmd := exec.Command(bin)
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Skip("cannot start a process:", err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	if _, err := in.Write([]byte("\n")); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(out).ReadString('\n'); err != nil {
		t.Fatal("the process did not start its program:", err)
	}
	return cmd.Process.Pid
}

func processInfo(pane string, shell int) string {
	return fmt.Sprintf(`{"id":"lem","result":{"type":"pane_process_info","process_info":{"pane_id":%q,"shell_pid":%d,"foreground_process_group_id":%d,"foreground_processes":[]}}}`+"\n", pane, shell, shell)
}

func shellAt(t *testing.T, pid int) Shell {
	t.Helper()
	start, ok := procStart(pid)
	if !ok {
		t.Fatalf("no start of process %d", pid)
	}
	return Shell{pid, start}
}

func self(t *testing.T) Server {
	t.Helper()
	start, ok := procStart(os.Getpid())
	if !ok {
		t.Fatal("no start of this process")
	}
	return Server{os.Getpid(), start}
}

// herdr's word that the pane's shell leads the process's session makes it the pane's, and the
// server is the process the kernel says listens.
func TestPaneOfAProcessInAPane(t *testing.T) {
	var shellPID atomic.Int64
	got := make(chan string, 1)
	sock := fakeServer(t, func(req string) string {
		got <- req
		return processInfo("w1:p2", int(shellPID.Load()))
	})
	shell := inPane(t, "HERDR_ENV=1", "HERDR_SOCKET_PATH="+sock, "HERDR_PANE_ID=w1:p2")
	shellPID.Store(int64(shell))
	srv, pane, ok := PaneOf(context.Background(), shell)
	if !ok || pane != shellAt(t, shell) || srv != self(t) {
		t.Fatalf("got %+v %+v %v", srv, pane, ok)
	}
	if asked := <-got; asked != `{"id":"lem","method":"pane.process_info","params":{"pane_id":"w1:p2"}}`+"\n" {
		t.Fatalf("asked %q", asked)
	}
}

// Planted: a process that names a pane in its environment, and is not in it. herdr's answer and
// the kernel's decide, never the environment.
func TestPaneOfRefusesWhatHerdrAndTheKernelDoNotSay(t *testing.T) {
	var answer atomic.Value
	sock := fakeServer(t, func(string) string { return answer.Load().(string) })
	shell := inPane(t, "HERDR_ENV=1", "HERDR_SOCKET_PATH="+sock, "HERDR_PANE_ID=w1:p2")
	// The pane's shell is another process: this one only says it is in the pane.
	other := inPane(t)
	answer.Store(processInfo("w1:p2", other))
	if _, _, ok := PaneOf(context.Background(), shell); ok {
		t.Fatal("a process not in the pane was taken for the pane's")
	}
	for name, a := range map[string]string{
		"no shell":       `{"id":"lem","result":{"type":"pane_process_info","process_info":{"pane_id":"w1:p2"}}}` + "\n",
		"another type":   strings.Replace(processInfo("w1:p2", shell), "pane_process_info", "pane_info", 1),
		"another id":     strings.Replace(processInfo("w1:p2", shell), `"id":"lem"`, `"id":"x"`, 1),
		"an error":       `{"id":"lem","error":{"code":"pane_not_found","message":"pane not found"}}` + "\n",
		"the shell is 1": processInfo("w1:p2", 1),
		"over the size":  strings.Replace(processInfo("w1:p2", shell), `"foreground_processes":[]`, `"x":"`+strings.Repeat("x", maxAnswer)+`"`, 1),
		"not JSON":       "hello\n",
		"no line's end":  strings.TrimSuffix(processInfo("w1:p2", shell), "\n"),
	} {
		answer.Store(a)
		if _, _, ok := PaneOf(context.Background(), shell); ok {
			t.Errorf("%s: taken", name)
		}
	}
	answer.Store(processInfo("w1:p2", shell))
	if _, _, ok := PaneOf(context.Background(), shell); !ok {
		t.Fatal("the control: the right answer was not taken")
	}
	// An environment that is not herdr's.
	for name, env := range map[string][]string{
		"not in herdr":      {"HERDR_SOCKET_PATH=" + sock, "HERDR_PANE_ID=w1:p2"},
		"no pane":           {"HERDR_ENV=1", "HERDR_SOCKET_PATH=" + sock},
		"a bad pane":        {"HERDR_ENV=1", "HERDR_SOCKET_PATH=" + sock, "HERDR_PANE_ID=w1:p2\"}"},
		"a relative socket": {"HERDR_ENV=1", "HERDR_SOCKET_PATH=x.sock", "HERDR_PANE_ID=w1:p2"},
	} {
		p := inPane(t, env...)
		answer.Store(processInfo("w1:p2", p))
		if _, _, ok := PaneOf(context.Background(), p); ok {
			t.Errorf("%s: taken", name)
		}
	}
}

// A server of another user's is not asked which pane a process is in.
func TestPaneOfOnlyTheUsersServer(t *testing.T) {
	var shellPID atomic.Int64
	sock := fakeServer(t, func(string) string { return processInfo("w1:p2", int(shellPID.Load())) })
	shell := inPane(t, "HERDR_ENV=1", "HERDR_SOCKET_PATH="+sock, "HERDR_PANE_ID=w1:p2")
	shellPID.Store(int64(shell))
	was := euid
	defer func() { euid = was }()
	euid = func() int { return was() + 1 }
	if _, _, ok := PaneOf(context.Background(), shell); ok {
		t.Fatal("another user's server was believed")
	}
}

// A server that does not answer, and a read of the process that never ends, are given up on
// within Wait.
func TestPaneOfIsBounded(t *testing.T) {
	sock := fakeServer(t, func(string) string { return "" })
	shell := inPane(t, "HERDR_ENV=1", "HERDR_SOCKET_PATH="+sock, "HERDR_PANE_ID=w1:p2")
	start := time.Now()
	if _, _, ok := PaneOf(context.Background(), shell); ok {
		t.Fatal("taken")
	}
	if took := time.Since(start); took > Wait+time.Second {
		t.Fatalf("a silent server: took %v", took)
	}
	stuck, returned := make(chan struct{}), make(chan struct{})
	was := readProc
	readProc = func(int, string, int) ([]byte, bool) {
		defer close(returned)
		<-stuck
		return nil, false
	}
	start = time.Now()
	_, _, ok := PaneOf(context.Background(), shell)
	took := time.Since(start)
	close(stuck)
	<-returned
	readProc = was
	if ok || took > Wait+time.Second {
		t.Fatalf("a stuck read: %v after %v", ok, took)
	}
}

func plantHerdr(t *testing.T, pid int, comm string, env ...string) {
	t.Helper()
	d := filepath.Join(procRoot, strconv.Itoa(pid))
	if err := os.MkdirAll(d, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"comm": comm + "\n", "cmdline": "herdr\x00", "environ": strings.Join(env, "\x00") + "\x00",
	} {
		if err := os.WriteFile(filepath.Join(d, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// fakeProc shows planted processes, and this one's own stat, as the kernel would.
func fakeProc(t *testing.T) {
	t.Helper()
	was := procRoot
	root := t.TempDir()
	me := filepath.Join(root, strconv.Itoa(os.Getpid()))
	if err := os.MkdirAll(me, 0o700); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(was, strconv.Itoa(os.Getpid()), "stat"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(me, "stat"), b, 0o600); err != nil {
		t.Fatal(err)
	}
	procRoot = root
	t.Cleanup(func() { procRoot = was })
}

// The pane in focus, of the server the client in front is attached to, is named by the shell herdr
// says it has and by when the kernel says that began; only a process named herdr is asked.
func TestFocusOfAHerdrClient(t *testing.T) {
	var answer atomic.Value
	answer.Store(processInfo("w1:p2", 200))
	asked := make(chan string, 8)
	sock := fakeServer(t, func(req string) string { asked <- req; return answer.Load().(string) })
	fakeProc(t)
	plantHerdr(t, 100, "herdr", "HERDR_SOCKET_PATH="+sock)
	plantHerdr(t, 101, "bash", "HERDR_SOCKET_PATH="+sock)
	plantStat(t, 200, 77)
	plantStat(t, 1, 1)
	srv, pane, ok := Focus(context.Background(), 100, "/home/u")
	if !ok || pane != (Shell{200, 77}) || srv.PID != os.Getpid() {
		t.Fatalf("got %+v %+v %v", srv, pane, ok)
	}
	if got := <-asked; got != `{"id":"lem","method":"pane.process_info","params":{}}`+"\n" {
		t.Fatalf("asked %q", got)
	}
	if _, _, ok := Focus(context.Background(), 101, "/home/u"); ok {
		t.Fatal("a process not named herdr was asked")
	}
	for name, a := range map[string]string{
		"no shell":        strings.Replace(processInfo("w1:p2", 200), `"shell_pid":200,`, ``, 1),
		"the shell is 1":  processInfo("w1:p2", 1),
		"a shell gone":    processInfo("w1:p2", 201),
		"nothing focused": `{"id":"lem","error":{"code":"pane_not_found","message":"pane not found"}}` + "\n",
	} {
		answer.Store(a)
		if _, p, ok := Focus(context.Background(), 100, "/home/u"); ok {
			t.Errorf("%s: took %+v", name, p)
		}
	}
}

func plantStat(t *testing.T, pid int, start uint64) {
	t.Helper()
	d := filepath.Join(procRoot, strconv.Itoa(pid))
	if err := os.MkdirAll(d, 0o700); err != nil {
		t.Fatal(err)
	}
	stat := fmt.Sprintf("%d (sh) S 1 %d %d%s %d 0", pid, pid, pid, strings.Repeat(" 0", 15), start)
	if err := os.WriteFile(filepath.Join(d, "stat"), []byte(stat), 0o600); err != nil {
		t.Fatal(err)
	}
}

// A pane goes to another workspace, where herdr gives it another id and still answers to the one
// its shell was started with; then herdr updates in place, and another process answers, which has
// forgotten that one (seen of 0.8.2 and 0.9.5). What names the pane is the same all along, to an
// agent that links now and to where the focus is.
func TestAPaneKeepsItsNameWhenMovedOrItsServerReplaced(t *testing.T) {
	var id atomic.Value
	id.Store("w1:p2")
	var shellPID atomic.Int64
	var forgot atomic.Bool
	sock := fakeServer(t, func(req string) string {
		pane := id.Load().(string)
		switch {
		case strings.Contains(req, `"pane.list"`):
			return fmt.Sprintf(`{"id":"lem","result":{"type":"pane_list","panes":[{"pane_id":"w1:p9"},{"pane_id":%q}]}}`+"\n", pane)
		case strings.Contains(req, `"w1:p9"`):
			return processInfo("w1:p9", os.Getpid())
		case strings.Contains(req, `"w1:p2"`) && forgot.Load():
			return `{"id":"lem","error":{"code":"pane_not_found","message":"pane not found"}}` + "\n"
		}
		return processInfo(pane, int(shellPID.Load()))
	})
	shell := inPane(t, "HERDR_ENV=1", "HERDR_SOCKET_PATH="+sock, "HERDR_PANE_ID=w1:p2")
	shellPID.Store(int64(shell))
	client := clientOf(t, sock)
	wasPeer := peerCred
	t.Cleanup(func() { peerCred = wasPeer })
	same := func(what string, server int) {
		t.Helper()
		for name, ask := range map[string]func() (Server, Shell, bool){
			"the agent's pane": func() (Server, Shell, bool) { return PaneOf(context.Background(), shell) },
			"the focus":        func() (Server, Shell, bool) { return Focus(context.Background(), client, "/home/u") },
		} {
			if srv, pane, ok := ask(); !ok || pane != shellAt(t, shell) || srv.PID != server {
				t.Fatalf("%s, %s: %+v %+v %v", what, name, srv, pane, ok)
			}
		}
	}
	same("as it began", os.Getpid())
	id.Store("w2:p1")
	same("moved", os.Getpid())
	next := inPane(t)
	peerCred = func(c *net.UnixConn) (int, int, error) {
		uid, _, err := wasPeer(c)
		return uid, next, err
	}
	forgot.Store(true)
	same("its server replaced", next)
}

// clientOf starts a process the kernel names herdr, with the arguments and environment of a client
// of the server at sock: cat waits as herdr's screen does.
func clientOf(t *testing.T, sock string) int {
	t.Helper()
	cat, err := exec.LookPath("cat")
	if err != nil {
		t.Skip("no cat to stand in for herdr")
	}
	src, err := os.ReadFile(cat)
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(t.TempDir(), "herdr")
	if err := os.WriteFile(bin, src, 0o700); err != nil {
		t.Fatal(err)
	}
	return started(t, bin, "HERDR_SOCKET_PATH="+sock)
}

// eventServer acknowledges a subscription, then sends what comes on send, one line each.
func eventServer(t *testing.T, ack string, send <-chan string) string {
	t.Helper()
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
		c, err := l.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		if req, err := bufio.NewReader(c).ReadString('\n'); err != nil || req != subscribe {
			return
		}
		_, _ = c.Write([]byte(ack))
		for line := range send {
			if _, err := c.Write([]byte(line)); err != nil {
				return
			}
		}
	}()
	return sock
}

const ack = `{"id":"lem","result":{"type":"subscription_started"}}` + "\n"

// Each event tells of a change; the watch ends with ctx, with the server, and at a line over the
// bound.
func TestChangesTellOfEachEvent(t *testing.T) {
	fakeProc(t)
	send := make(chan string)
	plantHerdr(t, 100, "herdr", "HERDR_SOCKET_PATH="+eventServer(t, ack, send))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	srv, changed, ok := Changes(ctx, 100, "/home/u")
	if !ok || srv.PID != os.Getpid() {
		t.Fatalf("got %+v %v", srv, ok)
	}
	send <- `{"event":"pane_focused","data":{"type":"pane_focused","pane_id":"w1:p3","workspace_id":"w1"}}` + "\n"
	if _, open := <-changed; !open {
		t.Fatal("closed at an event")
	}
	send <- `{"event":"pane_focused","data":{"x":"` + strings.Repeat("x", maxAnswer) + `"}}` + "\n"
	select {
	case _, open := <-changed:
		if open {
			// The first event's wake may come late; the next must be the end.
			if _, open = <-changed; open {
				t.Fatal("not ended at a line over the bound")
			}
		}
	case <-time.After(5 * time.Second):
		t.Fatal("not ended at a line over the bound")
	}
	close(send)

	// Ended with ctx.
	send2 := make(chan string)
	defer close(send2)
	plantHerdr(t, 102, "herdr", "HERDR_SOCKET_PATH="+eventServer(t, ack, send2))
	ctx2, cancel2 := context.WithCancel(context.Background())
	_, changed2, ok := Changes(ctx2, 102, "/home/u")
	if !ok {
		t.Fatal("no watch")
	}
	cancel2()
	select {
	case <-changed2:
	case <-time.After(5 * time.Second):
		t.Fatal("not ended with its context")
	}

	// No acknowledgement, another user's server: no watch.
	send3 := make(chan string)
	defer close(send3)
	plantHerdr(t, 103, "herdr", "HERDR_SOCKET_PATH="+eventServer(t, `{"id":"lem","error":{"code":"x","message":"y"}}`+"\n", send3))
	if _, _, ok := Changes(context.Background(), 103, "/home/u"); ok {
		t.Fatal("a refused subscription was taken")
	}
	send4 := make(chan string)
	defer close(send4)
	plantHerdr(t, 104, "herdr", "HERDR_SOCKET_PATH="+eventServer(t, ack, send4))
	was := euid
	euid = func() int { return was() + 1 }
	_, _, ok = Changes(context.Background(), 104, "/home/u")
	euid = was
	if ok {
		t.Fatal("another user's server was watched")
	}
}

// Planted: the process that listens is one the kernel names pid 1 or none, or one whose start the
// kernel no longer tells. None of them is asked anything: a server not known by its process and
// start cannot be told from another.
func TestDialOnlyAServerTheKernelNames(t *testing.T) {
	sock := fakeServer(t, func(string) string { return paneAnswer(`"focused":true,"cwd":"/w"`) })
	if _, srv, ok := call(context.Background(), sock, request); !ok || srv.PID != os.Getpid() || srv.Start == 0 {
		t.Fatalf("the server itself: %+v, %v", srv, ok)
	}
	wasPeer, wasStart := peerCred, startOf
	t.Cleanup(func() { peerCred, startOf = wasPeer, wasStart })
	for _, pid := range []int{1, 0, -1} {
		peerCred = func(c *net.UnixConn) (int, int, error) {
			uid, _, err := wasPeer(c)
			return uid, pid, err
		}
		if _, srv, ok := call(context.Background(), sock, request); ok {
			t.Errorf("a listener the kernel names %d was taken as %+v", pid, srv)
		}
	}
	peerCred = wasPeer
	startOf = func(int) (uint64, bool) { return 0, false }
	if _, srv, ok := call(context.Background(), sock, request); ok {
		t.Errorf("a listener whose start is not known was taken as %+v", srv)
	}
}

// An answer is a line of at most maxAnswer bytes. Planted: one a byte longer, and a server that
// sends without end. The one is refused; of the other no more than the limit is read.
func TestAnswerIsBounded(t *testing.T) {
	line := func(n int) string {
		a := paneAnswer(`"focused":true,"cwd":"/w","label":""`)
		return strings.Replace(a, `"label":""`, `"label":"`+strings.Repeat("x", n-len(a))+`"`, 1)
	}
	for n, want := range map[int]bool{maxAnswer: true, maxAnswer + 1: false} {
		a := line(n)
		sock := fakeServer(t, func(string) string { return a })
		if got, _, ok := call(context.Background(), sock, request); ok != want || ok && len(got) != n {
			t.Errorf("an answer of %d bytes: %d, %v", n, len(got), ok)
		}
	}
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
	const sent = 16 << 20
	wrote := make(chan int, 1)
	go func() {
		c, err := l.Accept()
		if err != nil {
			wrote <- 0
			return
		}
		defer c.Close()
		chunk := []byte(strings.Repeat("x", 64<<10))
		n := 0
		for n < sent {
			m, err := c.Write(chunk)
			if n += m; err != nil {
				break
			}
		}
		wrote <- n
	}()
	if _, _, ok := call(context.Background(), sock, request); ok {
		t.Fatal("an answer without end was taken")
	}
	if n := <-wrote; n >= sent {
		t.Fatalf("all %d bytes of an answer without end were read", n)
	}
}

// A number that another process has by now is not the process it was.
func TestAProcessRunsUnderItsOwnStartAlone(t *testing.T) {
	me := self(t)
	if !Runs(me.PID, me.Start) || Runs(me.PID, me.Start+1) {
		t.Fatal("a process is told by its number alone")
	}
}
