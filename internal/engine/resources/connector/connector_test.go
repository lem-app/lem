// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package connector

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"time"

	"github.com/lem-app/lem/internal/engine/dial"
)

const (
	soon = 20 * time.Second
	// How long nothing is to happen.
	still = 200 * time.Millisecond
)

// stream is the asking machine's end of one, and has in the test's hands what the service sees and says.
type stream struct {
	r, heard *io.PipeReader
	w, says  *io.PipeWriter

	mu         sync.Mutex
	ended, fin bool
	cut        chan struct{}
}

func newStream() *stream {
	s := &stream{cut: make(chan struct{})}
	s.r, s.says = io.Pipe()
	s.heard, s.w = io.Pipe()
	return s
}

func (s *stream) Read(p []byte) (int, error) {
	n, err := s.r.Read(p)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ended = s.ended || err == io.EOF
	return n, err
}

func (s *stream) Write(p []byte) (int, error) { return s.w.Write(p) }

func (s *stream) CloseWrite() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.fin = true
	return s.w.Close()
}

func (s *stream) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended && s.fin {
		return nil
	}
	s.ended, s.fin = true, true
	close(s.cut)
	_ = s.r.CloseWithError(net.ErrClosed)
	_ = s.w.CloseWithError(net.ErrClosed)
	return nil
}

// breaks is the stream's end by the other machine or with the connection.
func (s *stream) breaks(why error) {
	_ = s.says.CloseWithError(why)
	_ = s.heard.CloseWithError(why)
}

type clock struct {
	mu   sync.Mutex
	sets map[*alarm]struct{}
}

type alarm struct {
	d time.Duration
	f func()
}

func (c *clock) Now() time.Duration { return 0 }

func (c *clock) AfterFunc(d time.Duration, f func()) func() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	a := &alarm{d, f}
	c.sets[a] = struct{}{}
	return func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		_, was := c.sets[a]
		delete(c.sets, a)
		return was
	}
}

// ring calls what waits for d, and says how many that was.
func (c *clock) ring(d time.Duration) (n int) {
	c.mu.Lock()
	var due []func()
	for a := range c.sets {
		if a.d == d {
			due = append(due, a.f)
			delete(c.sets, a)
		}
	}
	c.mu.Unlock()
	for _, f := range due {
		f()
	}
	return len(due)
}

const (
	again  = time.Minute
	unread = 5 * time.Minute
)

type rig struct {
	t     *testing.T
	sock  string
	clock *clock
	moved chan struct{}
	stop  func()
	// What the helper is given to send is typed.
	keyboard bool

	mu     sync.Mutex
	held   []Service
	states map[string]dial.State
	opens  func(ctx context.Context, id string) (Stream, error)
	opened chan *stream
	asked  []string
}

var (
	postgres = Service{ID: "mgr_postgres", Name: "postgres", Machine: "devbox"}
	redis    = Service{ID: "mgr_redis", Name: "redis", Machine: "devbox"}
	other    = Service{ID: "mgr_other", Name: "postgres", Machine: "laptop"}
)

func newRig(t *testing.T, uid *int, held ...Service) *rig {
	t.Helper()
	// Short: a socket's path is limited to about a hundred bytes.
	root, err := os.MkdirTemp("", "co")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	r := &rig{t: t, sock: filepath.Join(root, "lem", "connect.sock"), clock: &clock{sets: map[*alarm]struct{}{}}, moved: make(chan struct{}, 1),
		held: held, states: map[string]dial.State{}, opened: make(chan *stream, 16)}
	r.starts(uid)
	return r
}

func (r *rig) starts(uid *int) {
	r.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	over := make(chan error, 1)
	go func() {
		over <- Serve(ctx, Config{Socket: r.sock, Moved: r.moved, Unread: unread, Clock: r.clock, Logf: r.t.Logf, uid: uid,
			Services: func() ([]Service, time.Duration) {
				r.mu.Lock()
				defer r.mu.Unlock()
				return slices.Clone(r.held), again
			},
			State: func(id string) dial.State {
				r.mu.Lock()
				defer r.mu.Unlock()
				return r.states[id]
			},
			Open: r.open})
	}()
	r.stop = sync.OnceFunc(func() {
		cancel()
		select {
		case err := <-over:
			if err != nil {
				r.t.Error(err)
			}
		case <-time.After(soon):
			r.t.Error("it does not end")
		}
	})
	r.t.Cleanup(r.stop)
	r.placed()
}

// placed waits until the sockets are those of what is held.
func (r *rig) placed() {
	r.t.Helper()
	r.until("its sockets", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		want := []string{}
		for _, v := range r.held {
			if p := r.path(v); !v.Ended && fits(p) {
				want = append(want, p)
			}
		}
		slices.Sort(want)
		return slices.Equal(r.sockets(), want) && r.mode(r.sock) == os.ModeSocket|0o600
	})
}

func (r *rig) path(v Service) string {
	return filepath.Join(filepath.Dir(r.sock), "services", v.Machine, v.Name+".sock")
}

func (r *rig) sockets() []string {
	all := []string{}
	_ = filepath.WalkDir(filepath.Join(filepath.Dir(r.sock), "services"), func(p string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() && r.mode(p) == os.ModeSocket|0o600 {
			all = append(all, p)
		}
		return nil
	})
	return all
}

func (r *rig) mode(path string) os.FileMode {
	fi, err := os.Lstat(path)
	if err != nil {
		return 0
	}
	return fi.Mode()
}

func (r *rig) until(what string, f func() bool) {
	r.t.Helper()
	for end := time.Now().Add(soon); !f(); time.Sleep(2 * time.Millisecond) {
		if time.Now().After(end) {
			r.t.Fatalf("not in %s: %s", soon, what)
		}
	}
}

func (r *rig) open(ctx context.Context, id string) (Stream, error) {
	r.mu.Lock()
	r.asked = append(r.asked, id)
	opens := r.opens
	r.mu.Unlock()
	if opens != nil {
		return opens(ctx, id)
	}
	st := newStream()
	r.opened <- st
	return st, nil
}

func (r *rig) openings() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.asked)
}

func (r *rig) holds(held ...Service) {
	r.mu.Lock()
	r.held = held
	r.mu.Unlock()
}

func (r *rig) moves(held ...Service) {
	r.t.Helper()
	r.holds(held...)
	r.moved <- struct{}{}
	r.placed()
}

func get[T any](t *testing.T, what string, c <-chan T) T {
	t.Helper()
	select {
	case v := <-c:
		return v
	case <-time.After(soon):
		t.Fatalf("not in %s: %s", soon, what)
		panic("unreachable")
	}
}

func (r *rig) dials(path string) *net.UnixConn {
	r.t.Helper()
	c, err := net.Dial("unix", path)
	if err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(func() { _ = c.Close() })
	return c.(*net.UnixConn)
}

type ran struct {
	out string
	err error
}

func (r *rig) connects(service, machine string, stdin io.Reader) <-chan ran {
	done := make(chan ran, 1)
	go func() {
		var out bytes.Buffer
		err := Connect(context.Background(), r.sock, service, machine, stdin, r.keyboard, &out)
		done <- ran{out.String(), err}
	}()
	return done
}

func refusal(err error) (r Refusal) {
	if no := (*Refusal)(nil); errors.As(err, &no) {
		return *no
	}
	return Refusal{Code: Code(fmt.Sprintf("no refusal: %v", err))}
}

func ptr[T any](v T) *T { return &v }

func readAll(r io.Reader) <-chan ran {
	done := make(chan ran, 1)
	go func() {
		b, err := io.ReadAll(r)
		done <- ran{string(b), err}
	}()
	return done
}

func someBytes(n int) string {
	b := make([]byte, n)
	_, _ = rand.NewChaCha8([32]byte{2}).Read(b)
	return string(b)
}

// Planted: a program of another OS user that has got past the directory.
func TestAnotherUsersProgramIsRefusedAtEverySocket(t *testing.T) {
	r := newRig(t, ptr(os.Geteuid()+1), postgres)
	for _, path := range []string{r.sock, r.path(postgres)} {
		c := r.dials(path)
		_, _ = c.Write([]byte(`{"service":"postgres"}` + "\n"))
		if got := get(t, "its end", readAll(c)); got.out != "" {
			t.Errorf("%s says %q", path, got.out)
		}
	}
	if n := r.openings(); len(n) != 0 {
		t.Errorf("reached: %q", n)
	}
}

func TestTheSocketsAreThisUsersAlone(t *testing.T) {
	r := newRig(t, nil, postgres)
	for _, dir := range []string{filepath.Dir(r.sock), filepath.Dir(filepath.Dir(r.path(postgres))), filepath.Dir(r.path(postgres))} {
		if m := r.mode(dir); m != os.ModeDir|0o700 {
			t.Errorf("%s: %v", dir, m)
		}
	}
	r.stop()
	// Planted: what an engine that was killed left, one of it opened to others.
	stale := filepath.Join(filepath.Dir(r.sock), "services", "gone", "x.sock")
	if err := os.MkdirAll(filepath.Dir(stale), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Dir(filepath.Dir(stale)), 0o777); err != nil {
		t.Fatal(err)
	}
	if ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: stale, Net: "unix"}); err != nil {
		t.Fatal(err)
	} else {
		ln.SetUnlinkOnClose(false)
		_ = ln.Close()
	}
	r.starts(nil)
	if m := r.mode(filepath.Join(filepath.Dir(r.sock), "services")); m != os.ModeDir|0o700 || r.mode(filepath.Dir(stale)) != 0 {
		t.Errorf("after an engine that was killed: %v, and %s is there: %v", m, stale, r.mode(stale))
	}
	r.stop()
	if err := os.Chmod(filepath.Dir(r.sock), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := Serve(t.Context(), Config{Socket: r.sock, Clock: r.clock, Logf: t.Logf}); err == nil || r.mode(r.sock) != 0 {
		t.Errorf("listens in a directory open to others: %v", err)
	}
}

// Planted: a socket in the engine's place where another user could have put one.
func TestTheHelperSaysNothingToASocketThatMayBeAnothers(t *testing.T) {
	r := newRig(t, nil)
	r.stop()
	ln, err := net.Listen("unix", r.sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if err := os.Chmod(filepath.Dir(r.sock), 0o755); err != nil {
		t.Fatal(err)
	}
	heard := make(chan ran, 2)
	go func() {
		for range 2 {
			if c, err := ln.Accept(); err == nil {
				heard <- <-readAll(c)
				_ = c.Close()
			}
		}
	}()
	if got := get(t, "the refusal", r.connects("postgres", "", strings.NewReader("secret"))); !errors.Is(got.err, ErrNotOurs) {
		t.Errorf("connected: %v", got.err)
	}
	if _, err := List(t.Context(), r.sock); !errors.Is(err, ErrNotOurs) {
		t.Errorf("listed: %v", err)
	}
	for range 2 {
		if got := get(t, "the end", heard); got.out != "" {
			t.Errorf("it was told %q", got.out)
		}
	}
}

func TestBytesGoBothWaysAndEachWayEndsByItself(t *testing.T) {
	up, down := someBytes(300<<10+7), someBytes(200<<10+11)
	ported := at(t, postgres, KindTCP)
	for name, reach := range map[string]func(*rig, io.Reader) <-chan ran{
		"the helper": func(r *rig, stdin io.Reader) <-chan ran { return r.connects("postgres", "devbox", stdin) },
		"a socket": func(r *rig, stdin io.Reader) <-chan ran {
			c := r.dials(r.path(postgres))
			go func() { _, _ = io.Copy(c, stdin); _ = c.CloseWrite() }()
			return readAll(c)
		},
		"a port": func(r *rig, stdin io.Reader) <-chan ran {
			c := r.calls(ported)
			go func() { _, _ = io.Copy(c, stdin); _ = c.CloseWrite() }()
			return readAll(c)
		},
	} {
		t.Run(name+", the program first", func(t *testing.T) {
			r := newRig(t, nil, ported, other)
			done := reach(r, strings.NewReader(up))
			st := get(t, "the stream", r.opened)
			if got := get(t, "all that was sent", readAll(st.heard)); got.err != nil || got.out != up {
				t.Fatalf("%d bytes, %v", len(got.out), got.err)
			}
			_, _ = io.WriteString(st.says, down)
			_ = st.says.Close()
			if got := get(t, "the end", done); got.err != nil || got.out != down {
				t.Errorf("%d bytes, %v", len(got.out), got.err)
			}
			if ids := r.openings(); !slices.Equal(ids, []string{postgres.ID}) {
				t.Errorf("reached %q", ids)
			}
			select {
			case <-st.cut:
				t.Error("cut off")
			default:
			}
		})
		t.Run(name+", the service first", func(t *testing.T) {
			r := newRig(t, nil, ported)
			stdin, types := io.Pipe()
			done := reach(r, stdin)
			st := get(t, "the stream", r.opened)
			_, _ = io.WriteString(st.says, down)
			_ = st.says.Close()
			go func() { _, _ = io.WriteString(types, up); _ = types.Close() }()
			if got := get(t, "all that was sent", readAll(st.heard)); got.err != nil || got.out != up {
				t.Fatalf("%d bytes, %v", len(got.out), got.err)
			}
			if got := get(t, "the end", done); got.err != nil || got.out != down {
				t.Errorf("%d bytes, %v", len(got.out), got.err)
			}
		})
	}
}

// Each says a word and waits for the other's, as SSH does, and learns of an end while its own way is open.
func TestAWordArrivesBeforeEitherEnds(t *testing.T) {
	ported := at(t, postgres, KindTCP)
	for name, reach := range map[string]func(*rig) io.Reader{
		"the helper": func(r *rig) io.Reader {
			stdin, _ := io.Pipe()
			shown, out := io.Pipe()
			go func() { _ = Connect(context.Background(), r.sock, "postgres", "", stdin, false, out) }()
			return shown
		},
		"a socket": func(r *rig) io.Reader { return r.dials(r.path(postgres)) },
		"a port":   func(r *rig) io.Reader { return r.calls(ported) },
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, nil, ported)
			hears := reach(r)
			st := get(t, "the stream", r.opened)
			_, _ = io.WriteString(st.says, "word")
			if got := get(t, "a word", readAll(io.LimitReader(hears, 4))); got.out != "word" {
				t.Errorf("%+v", got)
			}
			_ = st.says.Close()
			if got := get(t, "the service's end", readAll(hears)); got.err != nil || got.out != "" {
				t.Errorf("%+v", got)
			}
		})
	}
}

func TestTheEngineStopsWithProgramsThatSayNothing(t *testing.T) {
	r := newRig(t, nil, postgres)
	asks, joins := r.dials(r.sock), r.dials(r.path(postgres))
	get(t, "the stream", r.opened)
	time.Sleep(still) // wait-ok: so that the other is taken too
	r.stop()
	for _, c := range []net.Conn{asks, joins} {
		if got := get(t, "its end", readAll(c)); got.out != "" {
			t.Errorf("%q", got.out)
		}
	}
	if m := r.mode(filepath.Join(filepath.Dir(r.sock), "services")); m != 0 {
		t.Errorf("the services' directory is left: %v", m)
	}
}

func TestWhatComesWithTheRequestIsTheServices(t *testing.T) {
	r := newRig(t, nil, postgres)
	c := r.dials(r.sock)
	_, _ = io.WriteString(c, `{"service":"postgres"}`+"\nselect ")
	st := get(t, "the stream", r.opened)
	_, _ = io.WriteString(c, "1")
	_ = c.CloseWrite()
	if got := get(t, "all that was sent", readAll(st.heard)); got.err != nil || got.out != "select 1" {
		t.Errorf("%+v", got)
	}
}

// Half a dump is no dump: the helper fails, and says no word of the other machine's.
func TestWhatIsCutOffIsNoEnd(t *testing.T) {
	const theirs = "\x1b]0;theirs\x07"
	for name, c := range map[string]struct {
		breaks func(*rig, *stream)
		want   Code
	}{
		"too much waits":        {func(_ *rig, st *stream) { st.breaks(&dial.ResetError{Code: "busy", Message: theirs}) }, Busy},
		"the service breaks":    {func(_ *rig, st *stream) { st.breaks(&dial.ResetError{Code: "unavailable", Message: theirs}) }, Failed},
		"in words of its own":   {func(_ *rig, st *stream) { st.breaks(&dial.ResetError{Code: theirs, Message: theirs}) }, Failed},
		"the connection breaks": {func(_ *rig, st *stream) { st.breaks(&dial.ClosedError{Reason: theirs}) }, Failed},
		"the access is over":    {func(r *rig, st *stream) { r.holds(); st.breaks(dial.ErrEnded) }, Ended},
		"the engine stops":      {func(r *rig, _ *stream) { r.stop() }, Failed},
		"after the service's end": {func(r *rig, st *stream) {
			_ = st.says.Close()
			_ = st.heard.CloseWithError(&dial.ResetError{Code: "busy"})
		}, Busy},
	} {
		cut := func(t *testing.T, keyboard bool) {
			r := newRig(t, nil, postgres)
			r.keyboard = keyboard
			stdin, types := io.Pipe()
			done := r.connects("postgres", "", stdin)
			st := get(t, "the stream", r.opened)
			_, _ = io.WriteString(st.says, "half")
			c.breaks(r, st)
			go func() { _, _ = io.WriteString(types, "more") }()
			got := get(t, "the end", done)
			if keyboard && name == "after the service's end" {
				if got.out != "half" || got.err != nil {
					t.Errorf("%+v", got)
				}
				return
			}
			// An engine that stops may do so before it has passed on what it was given.
			if no := refusal(got.err); got.out != "half" && (got.out != "" || name != "the engine stops") || no.Code != c.want || !no.Cut {
				t.Errorf("%q, %+v", got.out, no)
			}
		}
		t.Run(name, func(t *testing.T) { cut(t, false) })
		t.Run(name+", at a keyboard", func(t *testing.T) { cut(t, true) })
	}
	t.Run("the engine is killed", func(t *testing.T) {
		// Its end closes without a word, on what looks like any other byte.
		for _, said := range []string{"", `{"ok":true}` + "\n", `{"ok":true}` + "\n4\r\nhalf\r\n", `{"ok":true}` + "\n4\r\nhalf\r\n0\r\n", `{"ok":true}` + "\n4\r\nhalf\r\n0\r\n" + `{"ok":true}` + "\n"} {
			r := newRig(t, nil)
			r.stop()
			ln, err := net.Listen("unix", r.sock)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(r.sock, 0o600); err != nil {
				t.Fatal(err)
			}
			go func() {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				_, _ = c.Read(make([]byte, 100))
				_, _ = io.WriteString(c, said)
				_ = c.Close()
				_ = ln.Close()
			}()
			stdin, _ := io.Pipe()
			if got := get(t, "the end", r.connects("postgres", "", stdin)); refusal(got.err).Code != Failed {
				t.Errorf("after %q: %v", said, got.err)
			}
		}
	})
}

// The service must not take half of what was to be sent for all of it.
func TestStdinThatCannotBeReadIsNoEnd(t *testing.T) {
	r := newRig(t, nil, postgres)
	broken := errors.New("input/output error")
	done := r.connects("postgres", "", io.MultiReader(strings.NewReader("half"), iotest.ErrReader(broken)))
	st := get(t, "the stream", r.opened)
	if got := get(t, "what the service hears", readAll(st.heard)); got.err == nil {
		t.Errorf("the service takes %q for whole", got.out)
	}
	if got := get(t, "the end", done); !errors.Is(got.err, broken) {
		t.Errorf("%v", got.err)
	}
}

// Killed with half of its input sent, the helper closes its socket as one that has sent all does.
func TestAHelperThatWasStoppedHasNotEndedItsInput(t *testing.T) {
	ln, err := net.Listen("unix", filepath.Join(filepath.Dir(newRig(t, nil).sock), "s"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	for want, ends := range map[error]func(*net.UnixConn) error{io.EOF: (*net.UnixConn).CloseWrite, errStopped: (*net.UnixConn).Close} {
		c, err := net.Dial("unix", ln.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		ours, err := ln.Accept()
		if err != nil {
			t.Fatal(err)
		}
		defer ours.Close()
		_, _ = c.Write([]byte("half"))
		_ = ends(c.(*net.UnixConn))
		got := make([]byte, 5)
		if n, err := io.ReadFull(helper{ours.(*net.UnixConn)}, got); string(got[:n]) != "half" || (want == io.EOF) != (err == io.ErrUnexpectedEOF) || want != io.EOF && err != want {
			t.Errorf("%q %v, want %v", got[:n], err, want)
		}
	}
}

// A service that has answered and gone takes no more, and its answer is as whole as it was.
func TestAnAnswerIsWholeThoughTheRestIsNotTaken(t *testing.T) {
	for _, keyboard := range []bool{false, true} {
		r := newRig(t, nil, postgres)
		r.keyboard = keyboard
		stdin, types := io.Pipe()
		done := r.connects("postgres", "", stdin)
		st := get(t, "the stream", r.opened)
		_ = st.heard.CloseWithError(&dial.ResetError{Code: "busy"})
		_, _ = io.WriteString(types, "a word")
		time.Sleep(still) // wait-ok: nothing is to happen
		_, _ = io.WriteString(st.says, "all of it")
		_ = st.says.Close()
		got := get(t, "the end", done)
		if want := (Refusal{Code: Busy, Cut: true}); got.out != "all of it" || keyboard && got.err != nil || !keyboard && !reflect.DeepEqual(refusal(got.err), want) {
			t.Errorf("at a keyboard %v: %+v", keyboard, got)
		}
	}
}

type fullDisk struct{}

var errFull = errors.New("no space left on device")

func (fullDisk) Write([]byte) (int, error) { return 0, errFull }

// Half a dump is none either where it is the disk that ends it.
func TestOutputThatCannotBeWrittenIsNoEnd(t *testing.T) {
	r := newRig(t, nil, postgres)
	done := make(chan error, 1)
	go func() {
		done <- Connect(context.Background(), r.sock, "postgres", "", strings.NewReader(""), false, fullDisk{})
	}()
	st := get(t, "the stream", r.opened)
	_, _ = io.WriteString(st.says, "a dump")
	_ = st.says.Close()
	if err := get(t, "the end", done); !errors.Is(err, errFull) {
		t.Errorf("%v", err)
	}
}

func TestAProgramThatHasGoneHoldsNoStream(t *testing.T) {
	ends := func(t *testing.T, st *stream) {
		t.Helper()
		get(t, "the stream's end", st.cut)
	}
	stands := func(t *testing.T, st *stream) {
		t.Helper()
		select {
		case <-st.cut:
			t.Fatal("cut off")
		case <-time.After(still):
		}
	}
	helper := func(r *rig) *net.UnixConn {
		c := r.dials(r.sock)
		_, _ = c.Write([]byte(`{"service":"postgres","machine":"devbox"}` + "\n"))
		return c
	}
	t.Run("the helper is stopped", func(t *testing.T) {
		r := newRig(t, nil, postgres)
		c := helper(r)
		st := get(t, "the stream", r.opened)
		_ = c.CloseWrite()
		if got := get(t, "all that was sent", readAll(st.heard)); got.err != nil {
			t.Fatal(got.err)
		}
		stands(t, st)
		_ = c.Close()
		ends(t, st)
	})
	t.Run("the helper is stopped while it waits", func(t *testing.T) {
		r := newRig(t, nil, postgres)
		over := make(chan error, 1)
		waits := make(chan struct{})
		r.mu.Lock()
		r.opens = func(ctx context.Context, _ string) (Stream, error) {
			close(waits)
			<-ctx.Done()
			over <- ctx.Err()
			return nil, ctx.Err()
		}
		r.mu.Unlock()
		c := helper(r)
		get(t, "its asking", waits)
		_ = c.Close()
		get(t, "the end of its asking", over)
	})
	t.Run("a program at a socket", func(t *testing.T) {
		r := newRig(t, nil, postgres)
		c := r.dials(r.path(postgres))
		st := get(t, "the stream", r.opened)
		_, _ = c.Write([]byte("the last"))
		_ = c.CloseWrite()
		if got := get(t, "all that was sent", readAll(st.heard)); got.err != nil || got.out != "the last" {
			t.Fatalf("%q %v", got.out, got.err)
		}
		time.Sleep(still) // wait-ok: nothing is to happen
		if n := r.clock.ring(unread); n != 0 {
			t.Fatal("it is taken for gone while it listens")
		}
		_ = c.Close()
		stands(t, st)
		r.until("the wait for a service nobody hears", func() bool { return r.clock.ring(unread) == 1 })
		ends(t, st)
	})
	t.Run("a program at a socket whose service still speaks", func(t *testing.T) {
		r := newRig(t, nil, postgres)
		c := r.dials(r.path(postgres))
		st := get(t, "the stream", r.opened)
		_ = c.Close()
		go func() {
			for {
				if _, err := st.says.Write([]byte("x")); err != nil {
					return
				}
			}
		}()
		ends(t, st)
	})
}

// On macOS the kernel then still knows its user, and no process.
func TestAProgramThatIsGoneAtOnceIsHeard(t *testing.T) {
	r := newRig(t, nil, postgres)
	for range 50 {
		c := r.dials(r.path(postgres))
		_, _ = c.Write([]byte("a line"))
		_ = c.Close()
		st := get(t, "the stream", r.opened)
		if got := get(t, "all that was sent", readAll(st.heard)); got.err != nil || got.out != "a line" {
			t.Fatalf("%q %v", got.out, got.err)
		}
		_ = st.says.Close()
	}
}

func TestTheShortFormIsForOneMachineOnly(t *testing.T) {
	over := other
	over.Ended = true
	for name, c := range map[string]struct {
		held             []Service
		service, machine string
		opens            string
		want             Refusal
	}{
		"one":                      {[]Service{postgres, redis}, "postgres", "", postgres.ID, Refusal{}},
		"two":                      {[]Service{other, postgres}, "postgres", "", "", Refusal{Code: Several, Machines: []string{"devbox", "laptop"}}},
		"two, by the machine":      {[]Service{postgres, other}, "postgres", "laptop", other.ID, Refusal{}},
		"two, of which one ended":  {[]Service{over, postgres}, "postgres", "", postgres.ID, Refusal{}},
		"ended":                    {[]Service{over}, "postgres", "", "", Refusal{Code: Ended}},
		"ended, by the machine":    {[]Service{postgres, over}, "postgres", "laptop", "", Refusal{Code: Ended}},
		"no such service":          {[]Service{postgres}, "redis", "", "", Refusal{Code: Unknown}},
		"no such service there":    {[]Service{postgres, redis}, "redis", "laptop", "", Refusal{Code: Unknown}},
		"a name no service has":    {[]Service{postgres}, "../postgres", "", "", Refusal{Code: Unknown}},
		"a machine none is called": {[]Service{postgres}, "postgres", "$(reboot)", "", Refusal{Code: Unknown}},
		"in capitals":              {[]Service{postgres}, "POSTGRES", "", "", Refusal{Code: Unknown}},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, nil, c.held...)
			done := r.connects(c.service, c.machine, strings.NewReader(""))
			if c.opens != "" {
				st := get(t, "the stream", r.opened)
				_ = st.says.Close()
			}
			got := get(t, "the end", done)
			if c.opens != "" {
				if ids := r.openings(); got.err != nil || !slices.Equal(ids, []string{c.opens}) {
					t.Errorf("%v, reached %q", got.err, ids)
				}
				return
			}
			if no := refusal(got.err); !reflect.DeepEqual(no, c.want) || len(r.openings()) != 0 {
				t.Errorf("%+v, reached %q", no, r.openings())
			}
		})
	}
}

// Only the owner opens a port, from the dashboard: nothing said on the socket does, nor names anything but
// a service this machine has access to.
func TestNothingElseCanBeAskedFor(t *testing.T) {
	r := newRig(t, nil, postgres)
	for _, line := range []string{
		`{"service":"postgres","machine":"devbox","listen":{"port":15432,"kind":"tcp"}}`,
		`{"service":"postgres","listen":15432}`,
		`{"service":"postgres","port":15432}`,
		`{"service":"postgres","host":"127.0.0.1"}`,
		`{"service":"postgres","id":"mgr_postgres"}`,
		`{"service":"mgr_postgres"}`,
		`{"service":"postgres","service":"postgres"}`,
		`{"service":"postgres","Machine":"devbox"}`,
		`{"service":"postgres","machine":""}`,
		`{"service":["postgres"]}`,
		`{"listen":{"port":15432,"kind":"tcp"}}`,
		`{"list":true,"service":"postgres"}`,
		`{"list":false}`, `{}`, `[]`, `postgres`, ``,
	} {
		c := r.dials(r.sock)
		_, _ = io.WriteString(c, line+"\n")
		if got := get(t, "its end", readAll(c)); got.out != `{"error":"failed"}`+"\n" {
			t.Errorf("%s: %q", line, got.out)
		}
	}
	c := r.dials(r.sock)
	_, _ = io.WriteString(c, `{"service":"`+strings.Repeat("a", 1<<20))
	if got := get(t, "the end of one without an end", readAll(c)); got.out != "" {
		t.Errorf("%q", got.out)
	}
	if ids := r.openings(); len(ids) != 0 {
		t.Errorf("reached %q", ids)
	}
}

func TestASocketIsThereWhileTheAccessIs(t *testing.T) {
	r := newRig(t, nil, postgres)
	r.moves(postgres, redis, other)
	conn := r.dials(r.path(postgres))
	st := get(t, "the stream", r.opened)

	over := postgres
	over.Ended = true
	r.moves(over, redis)
	if m := r.mode(filepath.Dir(r.path(other))); m != 0 {
		t.Errorf("the directory of a machine with nothing left: %v", m)
	}
	if _, err := net.Dial("unix", r.path(postgres)); err == nil {
		t.Error("the socket of access that ended still answers")
	}
	// What is open ends with its connection to the other machine, which is the dialler's to end.
	_, _ = io.WriteString(st.says, "still")
	got := make([]byte, 5)
	if _, err := io.ReadFull(conn, got); err != nil || string(got) != "still" {
		t.Errorf("%q %v", got, err)
	}

	// The same name for another access.
	next := redis
	next.ID = "mgr_next"
	r.moves(next)
	r.until("the other access at that name", func() bool {
		c, err := net.Dial("unix", r.path(next))
		if err != nil {
			return false
		}
		defer c.Close()
		_ = c.SetReadDeadline(time.Now().Add(still))
		_, _ = c.Read(make([]byte, 1)) // the socket before it may have taken the call, and closed
		return slices.Contains(r.openings(), next.ID)
	})
	// Nobody says that an end has come.
	r.holds()
	r.until("the next look", func() bool { return r.clock.ring(again) > 0 })
	r.placed()
}

// Planted: a directory so long that the socket of a service has no path that fits.
func TestAPathTooLongForASocketLeavesTheHelper(t *testing.T) {
	long := Service{ID: "mgr_long", Name: strings.Repeat("s", 31), Machine: strings.Repeat("m", 31)}
	r := newRig(t, nil)
	r.stop()
	pad := len(r.path(long))
	r.sock = filepath.Join(filepath.Dir(r.sock), strings.Repeat("d", max(1, 107-pad)), "connect.sock")
	if err := os.Mkdir(filepath.Dir(r.sock), 0o700); err != nil {
		t.Fatal(err)
	}
	r.holds(long, postgres)
	r.starts(nil)
	rows, err := List(t.Context(), r.sock)
	if want := []Row{{Service: "postgres", Machine: "devbox", State: StateIdle}, {Service: long.Name, Machine: long.Machine, State: StateIdle, NoSocket: true}}; err != nil || !slices.Equal(rows, want) {
		t.Errorf("%+v %v", rows, err)
	}
	done := r.connects(long.Name, long.Machine, strings.NewReader("word"))
	st := get(t, "the stream", r.opened)
	if got := get(t, "what was sent", readAll(st.heard)); got.out != "word" || got.err != nil {
		t.Errorf("%q %v", got.out, got.err)
	}
	_ = st.says.Close()
	if got := get(t, "the end", done); got.err != nil {
		t.Error(got.err)
	}
}

func TestTheListSaysWhatIsReached(t *testing.T) {
	over := Service{ID: "mgr_over", Name: "api", Machine: "laptop", Ended: true}
	r := newRig(t, nil, over, other, redis, postgres)
	r.mu.Lock()
	r.states = map[string]dial.State{postgres.ID: dial.Connected, other.ID: dial.Changed, over.ID: dial.Connected}
	r.mu.Unlock()
	rows, err := List(t.Context(), r.sock)
	if want := []Row{{Service: "postgres", Machine: "devbox", State: StateConnected}, {Service: "redis", Machine: "devbox", State: StateIdle},
		{Service: "api", Machine: "laptop", State: StateEnded}, {Service: "postgres", Machine: "laptop", State: StateChanged}}; err != nil || !slices.Equal(rows, want) {
		t.Errorf("%+v %v", rows, err)
	}
	if rows, err := List(t.Context(), r.sock+"x"); !errors.Is(err, ErrNoEngine) || rows != nil {
		t.Errorf("without an engine: %+v %v", rows, err)
	}
}

// Whatever the other machine or the control plane says, a program is told one of our own words, and that access has
// ended only by what this machine holds.
func TestWhyIsInOurOwnWords(t *testing.T) {
	const theirs = "\x1b[2Jtheirs"
	for name, c := range map[string]struct {
		err  error
		want Code
	}{
		"refused by the control plane": {&dial.RefusedError{Code: "not_found"}, Refused},
		"by the other machine":         {&dial.RefusedError{Code: "rejected"}, Refused},
		"held back":                    {&dial.RefusedError{Code: "held"}, Held},
		"the other machine is off":     {&dial.RefusedError{Code: "unavailable"}, Off},
		"too often":                    {&dial.RefusedError{Code: "limited", Wait: time.Second}, Limited},
		"in other words":               {&dial.RefusedError{Code: theirs}, Failed},
		"refused after the answer":     {fmt.Errorf("%w: %w", dial.ErrNoPath, &dial.RefusedError{Code: "unavailable"}), Off},
		"no path":                      {fmt.Errorf("%w: 30s", dial.ErrNoPath), NoPath},
		"another key":                  {dial.ErrChanged, Changed},
		"no control session":           {dial.ErrOffline, Offline},
		"before the time is known":     {dial.ErrEnded, Offline},
		"no such service there":        {&dial.ResetError{Code: "not_found", Message: theirs}, Refused},
		"nothing at the port":          {&dial.ResetError{Code: "unavailable", Message: theirs}, Silent},
		"another user's program":       {&dial.ResetError{Code: "foreign_listener", Message: theirs}, Foreign},
		"no room":                      {&dial.ResetError{Code: "busy", Message: theirs}, Busy},
		"a word of its own":            {&dial.ResetError{Code: theirs, Message: theirs}, Failed},
		"says it ended":                {&dial.ResetError{Code: "ended", Message: "ended"}, Failed},
		"the control plane says so":    {&dial.ClosedError{Reason: "revoked"}, Failed},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, nil, postgres)
			r.mu.Lock()
			r.opens = func(context.Context, string) (Stream, error) { return nil, c.err }
			r.mu.Unlock()
			if no := refusal(get(t, "the end", r.connects("postgres", "", strings.NewReader(""))).err); !reflect.DeepEqual(no, Refusal{Code: c.want}) {
				t.Errorf("%+v", no)
			}
			r.mu.Lock()
			r.opens = func(context.Context, string) (Stream, error) { r.holds(); return nil, c.err }
			r.mu.Unlock()
			if no := refusal(get(t, "the end", r.connects("postgres", "", strings.NewReader(""))).err); no.Code != Ended {
				t.Errorf("once the access is over: %+v", no)
			}
		})
	}
}
