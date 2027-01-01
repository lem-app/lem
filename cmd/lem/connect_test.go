// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/dial"
	"github.com/lem-app/lem/internal/engine/resources/connector"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/protocol"
)

func TestConnectSaysThatThisReleaseCannotYet(t *testing.T) {
	stateHome(t)
	for _, args := range [][]string{{"connect"}, {"connect", "postgres"}, {"connect", "postgres", "devbox"}, {"connect", "--help"}} {
		if code, out, stderr := lem(t, args...); code != 1 || out != "" || stderr != "lem connect: this release of Lem cannot connect your machines to each other yet\n" {
			t.Errorf("%q: %d, %q, %q", args, code, out, stderr)
		}
	}
	if _, out, _ := lem(t, "help"); !strings.Contains(out, "lem enroll") || strings.Contains(out, "lem connect") {
		t.Error("the help names it")
	}
}

func offersMachinesHere(t *testing.T) {
	t.Helper()
	was := offersMachines
	offersMachines = func() bool { return true }
	t.Cleanup(func() { offersMachines = was })
	run, err := os.MkdirTemp("", "run")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(run) })
	t.Setenv("HOME", filepath.Join(run, "home"))
	t.Setenv("XDG_RUNTIME_DIR", run)
}

// connectsHere is an engine's end with these services, which answers as opens says.
func connectsHere(t *testing.T, opens func() (connector.Stream, error), held ...connector.Service) {
	t.Helper()
	offersMachinesHere(t)
	sock := layoutFrom(environment()).ConnectSock()
	if err := os.MkdirAll(filepath.Dir(sock), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := connector.Serve(ctx, connector.Config{Socket: sock, Clock: protocol.SystemClock(), Logf: t.Logf,
			Services: func() ([]connector.Service, time.Duration) { return held, time.Minute },
			State:    func(string) dial.State { return dial.Idle },
			Open:     func(context.Context, string) (connector.Stream, error) { return opens() }}); err != nil {
			t.Error(err)
		}
	}()
	t.Cleanup(func() { cancel(); <-done })
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if _, err := connector.List(ctx, sock); err == nil {
			return
		}
		if time.Now().After(end) {
			t.Fatal("the socket never came")
		}
	}
}

func devbox(name string) connector.Service {
	return connector.Service{ID: "mgr_" + name, Name: name, Machine: "devbox"}
}

// upper is a service that says what it hears in capitals, until it has heard all.
type upper struct {
	*io.PipeReader
	in  *io.PipeWriter
	end error
}

func newUpper(end error) *upper {
	r, w := io.Pipe()
	return &upper{r, w, end}
}
func (u *upper) Write(p []byte) (int, error) { return u.in.Write(bytes.ToUpper(p)) }
func (u *upper) CloseWrite() error           { return u.in.CloseWithError(u.end) }
func (u *upper) Close() error                { return u.PipeReader.Close() }

type closedOut struct {
	bytes.Buffer
	closed bool
}

func (c *closedOut) Close() error { c.closed = true; return nil }

func TestConnectPipes(t *testing.T) {
	var end error
	connectsHere(t, func() (connector.Stream, error) { return newUpper(end), nil }, devbox("postgres"))
	for _, args := range [][]string{{"connect", "postgres", "devbox"}, {"connect", "postgres"}} {
		var out closedOut
		var stderr bytes.Buffer
		if code := run(args, strings.NewReader("select 1"), &out, &stderr); code != 0 || out.String() != "SELECT 1" || stderr.Len() != 0 || !out.closed {
			t.Errorf("%q: %d, %q, %q, its output closed %v", args, code, out.String(), stderr.String(), out.closed)
		}
	}
	end = &dial.ResetError{Code: "busy", Message: "\x1b[2Jtheirs"}
	var out, stderr bytes.Buffer
	if code := run([]string{"connect", "postgres", "devbox"}, strings.NewReader("select 1"), &out, &stderr); code != 1 || out.String() != "SELECT 1" ||
		stderr.String() != "lem connect: cut off before the end: devbox is too busy\n" {
		t.Errorf("cut off: %d, %q, %q", code, out.String(), stderr.String())
	}
}

// answers is a service that has its say at once and ends, and hears whatever still comes.
type answers struct {
	io.Reader
	heard chan string
	all   bytes.Buffer
}

func (a *answers) Write(p []byte) (int, error) { return a.all.Write(p) }
func (a *answers) CloseWrite() error           { a.heard <- a.all.String(); return nil }
func (a *answers) Close() error                { return nil }

// As ssh -W does at a keyboard. What a pipe or a file still holds is on its way there.
func TestConnectEndsWithTheServiceAtAKeyboardAndWithItsInputElsewhere(t *testing.T) {
	heard := make(chan string, 1)
	connectsHere(t, func() (connector.Stream, error) {
		return &answers{Reader: strings.NewReader("the answer"), heard: heard}, nil
	}, devbox("postgres"))
	connects := func(stdin io.Reader) <-chan int {
		done := make(chan int, 1)
		go func() {
			var out, stderr bytes.Buffer
			code := run([]string{"connect", "postgres", "devbox"}, stdin, &out, &stderr)
			if out.String() != "the answer" || stderr.Len() != 0 {
				t.Errorf("%q, %q", out.String(), stderr.String())
			}
			done <- code
		}()
		return done
	}
	ends := func(what string, done <-chan int) {
		t.Helper()
		select {
		case code := <-done:
			if code != 0 {
				t.Errorf("%s: exit %d", what, code)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("%s: it does not end", what)
		}
	}
	_, keyboard := newPTY(t)
	ends("a keyboard where nobody types", connects(keyboard))

	r, w := pipeFiles(t)
	done := connects(r)
	select {
	case <-done:
		t.Fatal("a pipe still open: it ends")
	case <-time.After(200 * time.Millisecond):
	}
	_, _ = w.WriteString("the rest")
	_ = w.Close()
	ends("a pipe", done)
	if got := <-heard; got != "the rest" {
		t.Errorf("of a pipe the service hears %q", got)
	}

	nothing, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer nothing.Close()
	ends("a script's /dev/null", connects(nothing))
}

func TestConnectSaysWhyItCannot(t *testing.T) {
	over := connector.Service{ID: "mgr_over", Name: "api", Machine: "devbox", Ended: true}
	other := connector.Service{ID: "mgr_other", Name: "ssh", Machine: "laptop"}
	var err error
	connectsHere(t, func() (connector.Stream, error) { return nil, err }, devbox("postgres"), devbox("ssh"), other, over)
	for name, c := range map[string]struct {
		args string
		err  error
		want string
	}{
		"no such service":       {args: "mysql", want: "this machine has no access to mysql"},
		"none there":            {args: "postgres laptop", want: "this machine has no access to postgres on laptop"},
		"not a name":            {args: "\x1b[2J$(id) devbox", want: "this machine has no access to $(id) on devbox"},
		"on two":                {args: "ssh", want: "ssh is on more than one machine (devbox, laptop): name one, as in lem connect ssh devbox"},
		"ended":                 {args: "api devbox", want: "access to api on devbox has ended"},
		"no control session":    {args: "postgres devbox", err: dial.ErrOffline, want: "this machine is not connected to Lem now"},
		"the other one off":     {args: "postgres devbox", err: &dial.RefusedError{Code: "unavailable"}, want: "devbox is not connected to Lem now"},
		"off, in short":         {args: "postgres", err: &dial.RefusedError{Code: "unavailable"}, want: "the other machine is not connected to Lem now"},
		"an older copy":         {args: "postgres devbox", err: &dial.RefusedError{Code: "held"}, want: "this machine connected from an older copy: confirm in the dashboard that it was you"},
		"too often":             {args: "postgres devbox", err: &dial.RefusedError{Code: "limited"}, want: "too many attempts, try again in a few minutes"},
		"another key":           {args: "postgres devbox", err: dial.ErrChanged, want: "devbox is not the machine it was when access was given, so nothing was sent to it"},
		"no path":               {args: "postgres devbox", err: dial.ErrNoPath, want: "devbox could not be reached"},
		"refused":               {args: "postgres devbox", err: &dial.ResetError{Code: "not_found"}, want: "devbox did not let this machine in"},
		"busy":                  {args: "postgres devbox", err: &dial.ResetError{Code: "busy"}, want: "devbox is too busy"},
		"nothing at its port":   {args: "postgres devbox", err: &dial.ResetError{Code: "unavailable"}, want: "postgres on devbox is not running"},
		"another user's there":  {args: "postgres devbox", err: &dial.ResetError{Code: "foreign_listener"}, want: "another user's program answers as postgres on devbox"},
		"in words of its own":   {args: "postgres devbox", err: &dial.ResetError{Code: "\x1b[2J", Message: "\x1b[2J"}, want: "the connection to postgres on devbox failed"},
		"another, in the short": {args: "postgres", err: errors.New("x"), want: "the connection to postgres failed"},
	} {
		err = c.err
		code, out, stderr := lem(t, append([]string{"connect"}, strings.Split(c.args, " ")...)...)
		if code != 1 || out != "" || stderr != "lem connect: "+c.want+"\n" {
			t.Errorf("%s: %d, %q, %q", name, code, out, stderr)
		}
	}
}

func TestConnectLists(t *testing.T) {
	long := connector.Service{ID: "mgr_long", Name: strings.Repeat("s", 31), Machine: strings.Repeat("m", 31)}
	over := connector.Service{ID: "mgr_over", Name: "api", Machine: "devbox", Ended: true}
	connectsHere(t, nil, devbox("postgres"), over)
	if code, out, stderr := lem(t, "connect"); code != 0 || out != "api       devbox  ended\npostgres  devbox  idle\n" || stderr != "" {
		t.Errorf("%d, %q, %q", code, out, stderr)
	}
	var out bytes.Buffer
	for state, want := range map[connector.State]string{connector.StateConnected: "connected", connector.StateChanged: "machine changed"} {
		out.Reset()
		if err := printServices(&out, []connector.Row{{Service: "s", Machine: "m", State: state}}); err != nil || out.String() != "s  m  "+want+"\n" {
			t.Errorf("%s: %q %v", state, out.String(), err)
		}
	}
	out.Reset()
	if err := printServices(&out, []connector.Row{
		{Service: "api", Machine: "devbox", State: connector.StateConnected, Port: 18080, Refused: 3},
		{Service: "db", Machine: "devbox", State: connector.StatePortInUse, Port: 15432},
		{Service: "db", Machine: "laptop", State: connector.StateNoPort, Port: 15433},
	}); err != nil || out.String() != "api  devbox  connected                 127.0.0.1:18080, requests refused: 3\n"+
		"db   devbox  port in use               127.0.0.1:15432\n"+
		"db   laptop  port could not be opened  127.0.0.1:15433\n" {
		t.Errorf("%q %v", out.String(), err)
	}
	out.Reset()
	if err := printServices(&out, []connector.Row{{Service: long.Name, Machine: long.Machine, State: connector.StateIdle, NoSocket: true}}); err != nil ||
		out.String() != long.Name+"  "+long.Machine+"  idle, no socket: its path would be too long\n" {
		t.Errorf("%q %v", out.String(), err)
	}
	out.Reset()
	if err := printServices(&out, nil); err != nil || out.String() != "This machine has no access to services on your other machines.\n" {
		t.Errorf("%q %v", out.String(), err)
	}
}

func TestConnectWithoutItsEngine(t *testing.T) {
	offersMachinesHere(t)
	run := os.Getenv("XDG_RUNTIME_DIR")
	for _, args := range [][]string{{"connect"}, {"connect", "postgres"}} {
		if code, out, stderr := lem(t, args...); code != 1 || out != "" || stderr != "lem connect: the engine is not running\n" {
			t.Errorf("%q: %d, %q, %q", args, code, out, stderr)
		}
	}
	for _, args := range [][]string{{"connect", "a", "b", "c"}, {"connect", "postgres", ""}, {"connect", "--port", "15432"}} {
		if code, _, stderr := lem(t, args...); code != 2 || stderr != fmt.Sprintf(connectUsage, run+"/lem/services/MACHINE/SERVICE.sock") {
			t.Errorf("%q: %d, %q", args, code, stderr)
		}
	}
	// As in some cron jobs, where the engine may well run.
	t.Setenv("XDG_RUNTIME_DIR", "")
	for _, args := range [][]string{{"connect"}, {"connect", "postgres"}} {
		if code, out, stderr := lem(t, args...); code != 1 || out != "" || stderr != "lem connect: XDG_RUNTIME_DIR is not set here, and the engine's socket is under it\n" {
			t.Errorf("no runtime directory, %q: %d, %q, %q", args, code, out, stderr)
		}
	}
	t.Setenv("XDG_RUNTIME_DIR", run)
	// Planted: a socket where another user could have put one.
	sock := layoutFrom(environment()).ConnectSock()
	if err := os.MkdirAll(filepath.Dir(sock), 0o755); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if code, _, stderr := lem(t, "connect", "postgres"); code != 1 || stderr != "lem connect: what answers is not your engine, so nothing was sent to it\n" {
		t.Errorf("%d, %q", code, stderr)
	}
}

// The installer takes away what an engine that was killed left, by a name of its own for it.
func TestTheInstallerKnowsTheConnectorsDirectory(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		l := install.Layout{Home: "/h", RuntimeDir: "/r", OS: goos}
		if got, want := l.ServicesDir(), filepath.Join(filepath.Dir(l.ConnectSock()), connector.ServicesDir); got != want {
			t.Errorf("%s: %s, want %s", goos, got, want)
		}
	}
}
