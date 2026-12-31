// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package opener

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Set, this test program is another: a helper that asks for an address at a socket, or a program that
// listens at an address, says where, and takes whatever it is asked.
const (
	askAt    = "LEM_TEST_ASK_AT"
	listenAt = "LEM_TEST_LISTEN_AT"
)

func TestMain(m *testing.M) {
	if sock := os.Getenv(askAt); sock != "" {
		if !Ask(context.Background(), sock, os.Args[1]) {
			os.Exit(1)
		}
		os.Exit(0)
	}
	if at := os.Getenv(listenAt); at != "" {
		ln, err := shared.Listen(context.Background(), "tcp", at)
		if err != nil {
			fmt.Println(err)
			os.Exit(1)
		}
		go func() { _ = http.Serve(ln, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})) }()
		fmt.Println(ln.Addr())
		_, _ = os.Stdin.Read(make([]byte, 1))
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// shared listens beside others that do so too.
var shared = net.ListenConfig{Control: func(_, _ string, c syscall.RawConn) (err error) {
	if e := c.Control(func(fd uintptr) { err = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_REUSEPORT, 1) }); e != nil {
		return e
	}
	return err
}}

func listen(t *testing.T, at string) (ln net.Listener, port string) {
	t.Helper()
	ln, err := net.Listen("tcp", at)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	_, port, _ = net.SplitHostPort(ln.Addr().String())
	return ln, port
}

// another is a process of the same user's, beside this one, that listens at at.
func another(t *testing.T, at string) (port string) {
	t.Helper()
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(os.Environ(), listenAt+"="+at)
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = in.Close(); _ = cmd.Wait() })
	line, _ := bufio.NewReader(out).ReadString('\n')
	_, port, err = net.SplitHostPort(strings.TrimSpace(line))
	if err != nil {
		t.Fatalf("it listens nowhere: %q", line)
	}
	return port
}

func signIn(host, port string) string {
	return "https://id.example/authorize?redirect_uri=http://" + host + ":" + port + "/callback&state=s"
}

// Planted: sign-ins that name a port nobody has, and one that another program of the same user's
// has, as a page's link would to reach that one. Only the program that asks may be what is returned
// to, by the kernel's word.
func TestASignInReturnsToWhoAskedAlone(t *testing.T) {
	t.Parallel()
	var back Back
	r := serve(t, func(c *Config) {
		c.Ask = func(_ context.Context, _, _ string, b Back) bool { back = b; return true }
	})
	_, v4 := listen(t, "127.0.0.1:0")
	_, v6 := listen(t, "[::1]:0")
	_, all := listen(t, "0.0.0.0:0")
	free, none := listen(t, "127.0.0.1:0")
	_ = free.Close()
	for name, c := range map[string]struct {
		address string
		want    bool
	}{
		"its own":                        {signIn("127.0.0.1", v4), true},
		"its own, as localhost":          {signIn("localhost", v4), true},
		"its own, as localhost, by IPv6": {signIn("localhost", v6), true},
		"its own, by IPv6":               {signIn("[::1]", v6), true},
		"its own, at every address":      {signIn("localhost", all), true},
		"its own, but by IPv6":           {signIn("[::1]", v4), false},
		"its own, but by IPv4":           {signIn("127.0.0.1", v6), false},
		"nobody's":                       {signIn("localhost", none), false},
		"another program's":              {signIn("localhost", another(t, "127.0.0.1:0")), false},
	} {
		back = nil
		before := r.asked.Load()
		if got := Ask(context.Background(), r.sock, c.address); got != c.want || (r.asked.Load() != before) != c.want || (back != nil) != c.want {
			t.Errorf("%s: %v", name, got)
		}
	}
	back = &Return{}
	if !Ask(context.Background(), r.sock, page) || back != nil {
		t.Error("an address that is no sign-in returns to somewhere")
	}
}

// The program that listens is above the helper it runs. Planted: one further up, outside the
// terminal the helper is in.
func TestASignInReturnsWithinItsTerminal(t *testing.T) {
	t.Parallel()
	_, port := listen(t, "127.0.0.1:0")
	for name, c := range map[string]struct {
		above string
		want  bool
	}{
		"in the terminal":     {"trm", true},
		"in none":             {"", false},
		"in another terminal": {"other", false},
	} {
		r := serve(t, func(cfg *Config) {
			cfg.Terminal = func(_ context.Context, pid int) (string, error) {
				if pid == os.Getpid() {
					return c.above, nil
				}
				if parent, _, _ := peer.Real.Status(pid); parent == os.Getpid() {
					return "trm", nil
				}
				return "", nil
			}
		})
		cmd := exec.Command(os.Args[0], signIn("localhost", port))
		cmd.Env = append(os.Environ(), askAt+"="+r.sock)
		if err := cmd.Run(); (err == nil) != c.want || (r.asked.Load() == 1) != c.want {
			t.Errorf("%s: %v, asked %d times", name, err, r.asked.Load())
		}
	}
}

func to(t *testing.T, k *peer.Kernel, port string) *Return {
	t.Helper()
	o, ok := wire.OpenReturnOf(signIn("localhost", port))
	if !ok {
		t.Fatal("no sign-in")
	}
	_, start, _ := peer.Real.Status(os.Getpid())
	r := returnTo(k, peer.Process{PID: os.Getpid(), Start: start}, o)
	if r == nil {
		t.Fatal("this process does not listen")
	}
	return r
}

// One GET, as a browser on the machine would have made it. Where the program sends the browser next
// is not gone to, and its answer's status is all that is heard of it.
func TestGiveMakesOneRequest(t *testing.T) {
	t.Parallel()
	for status, want := range map[int]bool{200: true, 204: true, 302: true, 400: false, 404: false, 500: false} {
		ln, port := listen(t, "127.0.0.1:0")
		got := make(chan string, 8)
		var headers http.Header
		go func() {
			_ = http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/next" {
					headers = r.Header
				}
				got <- r.Method + " " + r.Host + r.RequestURI
				if r.URL.Path == "/next" {
					return
				}
				w.Header().Set("Location", "/next")
				w.WriteHeader(status)
			}))
		}()
		address := "http://localhost:" + port + "/callback?code=a%2Fb;c=\"%zz\"&state=s"
		r := to(t, &peer.Real, port)
		if !r.Takes(address) || r.Give(context.Background(), address) != want {
			t.Errorf("%d: not %v", status, want)
		}
		_ = ln.Close()
		close(got)
		var all []string
		for s := range got {
			all = append(all, s)
		}
		if !slices.Equal(all, []string{"GET " + strings.TrimPrefix(address, "http://")}) {
			t.Errorf("%d: the program was asked %q", status, all)
		}
		if want := (http.Header{"Accept-Encoding": {"gzip"}, "Connection": {"close"}, "User-Agent": {"Go-http-client/1.1"}}); !reflect.DeepEqual(headers, want) {
			t.Errorf("%d: with %v", status, headers)
		}
	}
}

// Planted: the program has ended and its number is another's, before the engine connects and in the
// moment that it does. The first is not connected to, and neither is told the code.
func TestGiveTellsNobodyElse(t *testing.T) {
	t.Parallel()
	for looks, connects := range map[int32]bool{0: false, 1: true} {
		ln, port := listen(t, "127.0.0.1:0")
		heard := make(chan []byte, 1)
		go func() {
			defer close(heard)
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
			b := make([]byte, 1)
			n, _ := c.Read(b)
			heard <- b[:n]
		}()
		var left atomic.Int32
		left.Store(1 + looks)
		r := to(t, &peer.Kernel{Status: func(pid int) (int, uint64, bool) {
			parent, start, ok := peer.Real.Status(pid)
			if left.Add(-1) < 0 {
				start++
			}
			return parent, start, ok
		}}, port)
		if r.Give(context.Background(), "http://localhost:"+port+"/callback?code=SECRET") {
			t.Errorf("after %d looks: taken", looks)
		}
		if !connects {
			_ = ln.Close()
		}
		if b, connected := <-heard; connected != connects || len(b) != 0 {
			t.Errorf("after %d looks: connected %v, heard %q", looks, connected, b)
		}
	}
}

// Planted: another program at the same port of the machine's other loopback address. Which of the two
// a dial to the name reaches first is the resolver's choice, so each is the program's once.
func TestGiveGoesToTheAddressThatWasLookedAt(t *testing.T) {
	t.Parallel()
	for its, others := range map[string]string{"127.0.0.1": "[::1]", "[::1]": "127.0.0.1"} {
		ln, port := listen(t, its+":0")
		got := make(chan string, 1)
		go func() {
			_ = http.Serve(ln, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got <- r.RequestURI }))
		}()
		another(t, others+":"+port)
		took := to(t, &peer.Real, port).Give(context.Background(), "http://localhost:"+port+"/callback?code=SECRET")
		select {
		case uri := <-got:
			if !took || uri != "/callback?code=SECRET" {
				t.Errorf("at %s: asked %q, taken %v", its, uri, took)
			}
		default:
			t.Errorf("at %s: the program at %s was told, taken %v", its, others, took)
		}
	}
}

// Planted: another program shares the port, and the kernel gives a connection to either.
func TestASharedPortIsNotReturnedTo(t *testing.T) {
	t.Parallel()
	ln, err := shared.Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	r := to(t, &peer.Real, port)
	another(t, "127.0.0.1:"+port)
	if r.held() || r.Give(context.Background(), "http://localhost:"+port+"/callback?code=a") {
		t.Error("given to a port that two share")
	}
	if returnTo(r.k, r.p, r.to) != nil {
		t.Error("asked about with a port that two share")
	}
}

// Planted: the program has let its port go, and another of the same user's has it.
func TestGiveLeavesAPortThatChangedHands(t *testing.T) {
	t.Parallel()
	ln, port := listen(t, "127.0.0.1:0")
	r := to(t, &peer.Real, port)
	_ = ln.Close()
	another(t, "127.0.0.1:"+port)
	if r.held() || r.Give(context.Background(), "http://localhost:"+port+"/callback?code=a") {
		t.Fatal("given to another program")
	}
}

// A program that never answers has as long as its ask, and no longer.
func TestGiveEndsWithItsTime(t *testing.T) {
	t.Parallel()
	_, port := listen(t, "127.0.0.1:0")
	r := to(t, &peer.Real, port)
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	done := make(chan bool, 1)
	go func() { done <- r.Give(ctx, "http://localhost:"+port+"/callback") }()
	select {
	case took := <-done:
		if took {
			t.Fatal("taken by a program that said nothing")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("still waiting")
	}
}

// The engine's end holds to the shared cases by itself, whatever wrote to its socket.
func TestTheSharedSignIns(t *testing.T) {
	t.Parallel()
	b, err := os.ReadFile("../../../../protocol/vectors/wire/open-ask.json")
	var v struct {
		Returns []struct{ ID, URL, At string }
	}
	if err != nil || json.Unmarshal(b, &v) != nil || len(v.Returns) < 20 {
		t.Fatalf("the vectors: %v, %d", err, len(v.Returns))
	}
	for _, c := range v.Returns {
		_, to, ok := parse([]byte(request1(c.URL)))
		if (to != nil) != (c.At != "") || to != nil && to.String() != c.At {
			t.Errorf("%s: returns to %v, %v", c.ID, to, ok)
		}
	}
}
