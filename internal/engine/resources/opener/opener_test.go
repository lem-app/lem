// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package opener

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const page = "https://a.example/SECRET"

// rig is an engine's end whose every process runs in terminal "trm", and whose page shows every
// question, until a test says otherwise.
type rig struct {
	sock  string
	asked atomic.Int32
	mu    sync.Mutex
	log   bytes.Buffer
}

func serve(t *testing.T, mod func(*Config)) *rig {
	t.Helper()
	// Short: a socket's path is limited to about a hundred bytes.
	root, err := os.MkdirTemp("", "op")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	r := &rig{sock: filepath.Join(root, "run", "open.sock")}
	cfg := Config{Socket: r.sock,
		Terminal: func(context.Context, int) (string, error) { return "trm", nil },
		Ask:      func(context.Context, string, string, Back) bool { return true },
		Logf: func(f string, a ...any) {
			r.mu.Lock()
			defer r.mu.Unlock()
			fmt.Fprintf(&r.log, f+"\n", a...)
		}}
	if mod != nil {
		mod(&cfg)
	}
	ask := cfg.Ask
	cfg.Ask = func(ctx context.Context, term, address string, back Back) bool {
		r.asked.Add(1)
		return ask(ctx, term, address, back)
	}
	ctx, cancel := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- Serve(ctx, cfg) }()
	t.Cleanup(func() {
		cancel()
		if err := <-served; err != nil {
			t.Errorf("Serve: %v", err)
		}
	})
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if fi, err := os.Stat(r.sock); err == nil && fi.Mode().Perm() == 0o600 {
			return r
		}
		if time.Now().After(end) {
			t.Fatal("the socket never came")
		}
	}
}

// says is what the engine answers a line written past the helper's own checks.
func (r *rig) says(t *testing.T, line string) string {
	t.Helper()
	c, err := net.Dial("unix", r.sock)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	_, _ = c.Write([]byte(line + "\n"))
	b, _ := bufio.NewReader(c).ReadString('\n')
	return strings.TrimSpace(b)
}

func request1(address string) string {
	b, _ := json.Marshal(request{1, address})
	return string(b)
}

func TestAPageShowsItOrThereIsNoOpener(t *testing.T) {
	t.Parallel()
	var term, address string
	r := serve(t, func(c *Config) {
		c.Ask = func(_ context.Context, on, a string, _ Back) bool { term, address = on, a; return true }
	})
	const with = "https://a.example/?a=1&b=<2>\"#é"
	if !Ask(context.Background(), r.sock, with) || term != "trm" || address != with {
		t.Fatalf("asked in %q about %q", term, address)
	}
	r = serve(t, func(c *Config) { c.Ask = func(context.Context, string, string, Back) bool { return false } })
	if Ask(context.Background(), r.sock, page) || r.asked.Load() != 1 {
		t.Fatal("a page that shows nothing passes for one that does")
	}
	if Ask(context.Background(), filepath.Join(filepath.Dir(r.sock), "none"), page) {
		t.Fatal("no engine passes for a page")
	}
}

// A page that says nothing: the program gets its answer in two seconds all the same, and what was
// asked is given up with it.
func TestNoAnswerIsNoOpener(t *testing.T) {
	t.Parallel()
	gaveUp := make(chan struct{})
	r := serve(t, func(c *Config) {
		c.Ask = func(ctx context.Context, _, _ string, _ Back) bool { <-ctx.Done(); close(gaveUp); return false }
	})
	began := time.Now()
	if Ask(context.Background(), r.sock, page) {
		t.Fatal("shown by nobody")
	}
	if d := time.Since(began); d < wait/2 || d > 4*wait {
		t.Errorf("answered after %v, not %v", d, wait)
	}
	select {
	case <-gaveUp:
	case <-time.After(10 * time.Second):
		t.Fatal("the ask outlives its helper")
	}
}

// Planted: the socket's directory was opened up, and another user's process connects.
func TestAnotherUserIsRefused(t *testing.T) {
	t.Parallel()
	stranger := os.Geteuid() + 1
	r := serve(t, func(c *Config) { c.uid = &stranger })
	if got := r.says(t, request1(page)); got != "" || r.asked.Load() != 0 {
		t.Fatalf("answered %q, asked %d times", got, r.asked.Load())
	}
}

// Planted: programs that write to the socket themselves, past the helper's checks.
func TestOnlyAWebAddressIsAskedAbout(t *testing.T) {
	t.Parallel()
	r := serve(t, nil)
	b, err := os.ReadFile("../../../../protocol/vectors/wire/open-ask.json")
	var v struct {
		Cases []struct {
			ID, URL string
			OK      bool
		}
	}
	if err != nil || json.Unmarshal(b, &v) != nil || len(v.Cases) < 20 {
		t.Fatalf("the vectors: %v, %d", err, len(v.Cases))
	}
	for _, c := range v.Cases {
		before := r.asked.Load()
		want := map[bool]string{true: `{"state":"shown"}`, false: `{"state":"no"}`}[c.OK]
		if got := r.says(t, request1(c.URL)); got != want || (r.asked.Load() != before) != c.OK {
			t.Errorf("%s: %q, asked %v", c.ID, got, r.asked.Load() != before)
		}
		if Ask(context.Background(), r.sock, c.URL) != c.OK {
			t.Errorf("%s: the helper's end says otherwise", c.ID)
		}
	}
	before := r.asked.Load()
	for _, line := range []string{``, `{}`, `[]`, `{"v":1}`, `{"v":2,"url":"https://a.example/"}`, `{"url":"https://a.example/"}`,
		`{"v":1,"url":"https://a.example/","terminal":"trm"}`, `{"v":1,"url":["https://a.example/"]}`,
		`{"v":1,"url":"https://a.example/","url":"https://b.example/"}`, `{"v":1,"url":null}`} {
		if got := r.says(t, line); got != `{"state":"no"}` {
			t.Errorf("%s: %q", line, got)
		}
	}
	if got := r.says(t, `{"v":1,"url":"https://a.example/`+strings.Repeat("a", maxLine)+`"}`); got != "" {
		t.Errorf("a line past the bound: %q", got)
	}
	if r.asked.Load() != before {
		t.Error("asked about what is no request")
	}
}

// A sign-in that ends on the machine itself, where the program that asks takes nothing, is not asked
// about: on the person's device it would end on nothing.
func TestASignInThatReturnsHereIsRefused(t *testing.T) {
	t.Parallel()
	r := serve(t, nil)
	for address, want := range map[string]bool{
		"https://a.example/auth?redirect_uri=http://localhost:1234/cb":                                             false,
		"https://a.example/auth?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcb&x=1":                               false,
		"https://a.example/auth?x=1&redirect_uri=HTTP%3a%2f%2fLocalhost%3a1234":                                    false,
		"https://a.example/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A1234%2Fcb":                                   false,
		"https://a.example/auth?redirect_uri=http%3A%2F%2F%5B%3A%3A1%5D%3A1234%2Fcb":                               false,
		"https://a.example/auth?redirect_uri=https%3A%2F%2Fapp.localhost%2Fcb":                                     false,
		"https://a.example/auth?redirect_uri=http%3A%2F%2Flocalhost":                                               false,
		"https://a.example/auth#redirect_uri=http://localhost:1234/cb":                                             false,
		"https://a.example/login?next=%2Fauth%3Fredirect_uri%3Dhttp%253A%252F%252Flocalhost%253A1234%252Fcb%26y=1": false,
		"https://a.example/auth?note=100%&redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcb":                         false,
		"https://a.example/auth?redirect_uri=https%3A%2F%2Fb.example%2Fcb":                                         true,
		"https://a.example/auth?redirect_uri=https%3A%2F%2Flocalhost.b.example%2Fcb":                               true,
		"https://a.example/localhost?q=localhost":                                                                  true,
		// Not a return: the page asks about it as a port of the machine's.
		"http://localhost:3000/": true,
	} {
		before := r.asked.Load()
		if got := Ask(context.Background(), r.sock, address); got != want || (r.asked.Load() != before) != want {
			t.Errorf("%s: %v", address, got)
		}
	}
}

// The terminal is that of the nearest process up from the helper that is in one, no further than
// the bound.
func TestTheTerminalIsLookedForAbove(t *testing.T) {
	t.Parallel()
	above, _, _ := peer.Real.Status(os.Getppid())
	in := map[int]string{os.Getppid(): "near", above: "far"}
	var got string
	r := serve(t, func(c *Config) {
		c.Terminal = func(_ context.Context, pid int) (string, error) { return in[pid], nil }
		c.Ask = func(_ context.Context, term, _ string, _ Back) bool { got = term; return true }
	})
	if !Ask(context.Background(), r.sock, page) || got != "near" {
		t.Fatalf("in terminal %q", got)
	}
	for name, terminal := range map[string]func(context.Context, int) (string, error){
		"no process up from it is in one": func(context.Context, int) (string, error) { return "", nil },
		"the holder does not say":         func(context.Context, int) (string, error) { return "", errors.New("stuck") },
	} {
		r := serve(t, func(c *Config) { c.Terminal = terminal })
		if Ask(context.Background(), r.sock, page) || r.asked.Load() != 0 {
			t.Errorf("%s: asked all the same", name)
		}
	}
	// The holder does not say of one on the way: it may be in a terminal that is not the next's.
	const stuck = -1
	for depth, want := range map[int]bool{maxAbove - 1: true, maxAbove: false, stuck: false} {
		r := serve(t, func(c *Config) {
			self := os.Getpid()
			// Each number is started by the next.
			c.kernel = &peer.Kernel{Now: func() uint64 { return 100 },
				Hold:   func(*net.UnixConn) (func() bool, func(), error) { return nil, func() {}, nil },
				Status: func(pid int) (int, uint64, bool) { return pid + 1, 50, true }}
			c.Terminal = func(_ context.Context, pid int) (string, error) {
				switch {
				case depth == stuck && pid == self+1:
					return "", errors.New("stuck")
				case pid == self+depth, depth == stuck && pid == self+2:
					return "trm", nil
				}
				return "", nil
			}
		})
		if got := Ask(context.Background(), r.sock, page); got != want {
			t.Errorf("a terminal %d up: %v", depth, got)
		}
	}
}

// Planted: a number on the way from the helper to its terminal is another process's by the time
// the terminal is known. Whoever has it now is not who asked.
func TestANumberGivenToAnotherIsRefused(t *testing.T) {
	t.Parallel()
	type proc struct {
		parent int
		start  uint64
	}
	const helper, node, shell = 1000001, 1000002, 1000003
	for name, tc := range map[string]struct {
		holds, dies bool
		then        map[int]proc
		want        bool
	}{
		"nothing happens":                       {holds: true, want: true},
		"nothing happens, an older kernel":      {want: true},
		"the helper ends":                       {holds: true, dies: true},
		"the helper's number changes hands":     {then: map[int]proc{helper: {node, 60}}},
		"the one between changes hands":         {holds: true, then: map[int]proc{node: {shell, 60}}},
		"the one between ends":                  {holds: true, then: map[int]proc{node: {}}},
		"the one between ended and was adopted": {holds: true, then: map[int]proc{helper: {2, 50}}},
		"the shell's number changes hands":      {holds: true, then: map[int]proc{shell: {2, 60}}},
	} {
		t.Run(name, func(t *testing.T) {
			var known atomic.Bool
			self := os.Getpid()
			r := serve(t, func(c *Config) {
				c.Terminal = func(_ context.Context, pid int) (string, error) {
					if pid != shell {
						return "", nil
					}
					known.Store(true)
					return "trm", nil
				}
				c.kernel = &peer.Kernel{Now: func() uint64 { return 100 },
					Hold: func(*net.UnixConn) (func() bool, func(), error) {
						if !tc.holds {
							return nil, func() {}, nil
						}
						return func() bool { return !tc.dies || !known.Load() }, func() {}, nil
					},
					Status: func(pid int) (int, uint64, bool) {
						if pid == self {
							pid = helper
						}
						p := map[int]proc{helper: {node, 50}, node: {shell, 40}, shell: {2, 30}}[pid]
						if q, is := tc.then[pid]; is && known.Load() {
							p = q
						}
						return p.parent, p.start, p != proc{}
					}}
			})
			if got := Ask(context.Background(), r.sock, page); got != tc.want || (r.asked.Load() == 1) != tc.want {
				t.Fatalf("shown %v, asked %d times", got, r.asked.Load())
			}
		})
	}
}

// Where the kernel cannot keep the helper in hand, one that connects in the moment it began is
// taken when it tries again, which it does by itself.
func TestAHelperAsNewAsItsConnectionTriesAgain(t *testing.T) {
	t.Parallel()
	var tries atomic.Int32
	r := serve(t, func(c *Config) {
		c.kernel = &peer.Kernel{Status: peer.Real.Status,
			Now: func() uint64 {
				if tries.Add(1) == 1 {
					return 0
				}
				return peer.Real.Now()
			},
			Hold: func(*net.UnixConn) (func() bool, func(), error) { return nil, func() {}, nil }}
	})
	if !Ask(context.Background(), r.sock, page) || tries.Load() != 2 || r.asked.Load() != 1 {
		t.Fatalf("%d tries, asked %d times", tries.Load(), r.asked.Load())
	}
}

// Planted: a program that asks over and over, at once. So many are looked at and the others are
// turned away, whatever becomes of the first; and nothing of any address is in the log.
func TestAsksAtOnceAreBounded(t *testing.T) {
	t.Parallel()
	hold := make(chan struct{})
	var now, most atomic.Int32
	r := serve(t, func(c *Config) {
		c.Ask = func(context.Context, string, string, Back) bool {
			n := now.Add(1)
			defer now.Add(-1)
			for m := most.Load(); n > m && !most.CompareAndSwap(m, n); m = most.Load() {
			}
			<-hold
			return true
		}
	})
	var wg sync.WaitGroup
	for range 10 * maxAsks {
		wg.Add(1)
		go func() { defer wg.Done(); Ask(context.Background(), r.sock, page) }()
	}
	for end := time.Now().Add(10 * time.Second); now.Load() < maxAsks; time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("%d at once", now.Load())
		}
	}
	close(hold)
	wg.Wait()
	if most.Load() != maxAsks {
		t.Fatalf("%d at once, not %d", most.Load(), maxAsks)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if strings.Contains(r.log.String(), "SECRET") {
		t.Fatalf("the log: %s", r.log.String())
	}
}

// Planted: programs that connect and say nothing, as many as are looked at at once. They are gone
// when a helper's time is.
func TestSilentConnectionsAreEnded(t *testing.T) {
	t.Parallel()
	r := serve(t, nil)
	for range maxAsks {
		c, err := net.Dial("unix", r.sock)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
	}
	for end := time.Now().Add(10 * wait); !Ask(context.Background(), r.sock, page); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("nobody can ask")
		}
	}
}

func TestTheLongestAddressFitsALine(t *testing.T) {
	t.Parallel()
	r := serve(t, nil)
	long := "https://a.example/"
	long += strings.Repeat(`"`, wire.MaxOpenAddress-len(long))
	if !Ask(context.Background(), r.sock, long) {
		t.Fatal("refused")
	}
}
