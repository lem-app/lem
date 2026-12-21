// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/pty"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// newPTY is a pseudo-terminal: the master is the person's keyboard and
// screen, the slave what /dev/tty would be.
func newPTY(t *testing.T) (master, slave *os.File) {
	t.Helper()
	m, s, err := pty.Open()
	if err != nil {
		t.Skipf("no pseudo-terminal here: %v", err)
	}
	t.Cleanup(func() { _ = m.Close(); _ = s.Close() })
	return m, s
}

func pipeFiles(t *testing.T) (r, w *os.File) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Close(); _ = w.Close() })
	return r, w
}

func TestConsoleSource(t *testing.T) {
	_, slave := newPTY(t)
	r, w := pipeFiles(t)
	noTTY := func() (*os.File, error) { return nil, errors.New("ENXIO") }

	opened := false
	c := openConsole(slave, slave, func() (*os.File, error) { opened = true; return nil, errors.New("x") })
	if !c.interactive || source(c) != io.Reader(slave) || opened {
		t.Fatalf("a terminal on stdin and stdout: interactive %v, opened /dev/tty %v", c.interactive, opened)
	}

	_, tty := newPTY(t)
	c = openConsole(r, w, func() (*os.File, error) { return tty, nil })
	if !c.interactive || source(c) != io.Reader(tty) || c.out != io.Writer(tty) || c.tty != tty {
		t.Fatal("piped stdin with a controlling terminal: not asked on /dev/tty")
	}

	// No controlling terminal (CI, ssh without -t, setsid): nothing is read, not
	// even stdin.
	stdin := strings.NewReader("yes\n")
	c = openConsole(stdin, w, noTTY)
	if c.interactive {
		t.Fatal("no terminal at all, yet interactive")
	}
	if b, _ := io.ReadAll(c.in); len(b) != 0 || stdin.Len() != len("yes\n") {
		t.Fatal("without a terminal the answers came from stdin")
	}

	f, err := os.CreateTemp(t.TempDir(), "tty")
	if err != nil {
		t.Fatal(err)
	}
	c = openConsole(r, w, func() (*os.File, error) { return f, nil })
	if c.interactive {
		t.Fatal("a regular file as /dev/tty counted as a terminal")
	}
	if _, err := f.Write([]byte("x")); err == nil {
		t.Fatal("the rejected /dev/tty was left open")
	}

	// stdin a terminal but stdout redirected, no controlling terminal: not
	// interactive, as the person would not see the approver.
	if c := openConsole(slave, w, noTTY); c.interactive {
		t.Fatal("a terminal on stdin only counted as a console")
	}

	_, other := newPTY(t)
	opened = false
	if c := openConsole(slave, other, func() (*os.File, error) { opened = true; return nil, errors.New("ENXIO") }); c.interactive || !opened {
		t.Fatal("two different terminals on stdin and stdout counted as one console")
	}

	// lem update and uninstall never reach the controlling terminal: a script's
	// </dev/null still means no.
	if ttyOpenerFor("update") != nil || ttyOpenerFor("uninstall") != nil || ttyOpenerFor("install") == nil {
		t.Fatal("which commands may ask on /dev/tty")
	}
	if c := openConsole(r, w, ttyOpenerFor("update")); c.interactive {
		t.Fatal("lem update asked on the controlling terminal")
	}

	// The binary's opener never opens a terminal from a test binary.
	if f, err := openControllingTTY(); err == nil {
		_ = f.Close()
		t.Fatal("a test binary opened /dev/tty")
	}
}

// Two opens of one terminal, as a shell gives a program, for a command that may not open /dev/tty.
// The name is what the macOS job selects its tests by.
func TestOneTerminalIsAConsoleOnDarwinToo(t *testing.T) {
	open := func() (*os.File, *os.File) {
		m, s, err := pty.Open()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = m.Close(); _ = s.Close() })
		return m, s
	}
	_, tty := open()
	_, other := open()
	fd, err := syscall.Dup(int(tty.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	again := os.NewFile(uintptr(fd), "tty")
	t.Cleanup(func() { _ = again.Close() })
	null, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = null.Close() })
	for _, cmd := range []string{"uninstall", "update"} {
		if c := openConsole(tty, again, ttyOpenerFor(cmd)); !c.interactive {
			t.Errorf("lem %s at a terminal asks nothing", cmd)
		}
		for what, f := range map[string][2]*os.File{
			"two terminals": {tty, other}, "</dev/null": {null, tty}, ">/dev/null": {tty, null}, "/dev/null twice": {null, null},
		} {
			if c := openConsole(f[0], f[1], ttyOpenerFor(cmd)); c.interactive {
				t.Errorf("lem %s, %s: taken for a person at a terminal", cmd, what)
			}
		}
	}
}

func source(c *console) io.Reader {
	if a, ok := c.in.(*answerReader); ok {
		return a.r
	}
	return c.in
}

// A "y" typed ahead (a second yes at the consent, a key pressed during the
// download) must not answer a later question unread.
func TestQuestionsDiscardTypeAhead(t *testing.T) {
	for _, typed := range []string{"n", "y"} {
		master, tty := newPTY(t)
		c := newConsole(tty, tty, tty, func() {})
		p := &termPrompter{in: bufio.NewReader(c.in), out: c.out, interactive: true, flush: c.flush}
		if _, err := master.Write([]byte("y\n")); err != nil { // typed ahead
			t.Fatal(err)
		}
		time.Sleep(100 * time.Millisecond)
		go func() {
			buf := make([]byte, 4096)
			var seen strings.Builder
			for !strings.Contains(seen.String(), "Enable linger? [y/N]") {
				n, err := master.Read(buf)
				if err != nil {
					return
				}
				seen.Write(buf[:n])
			}
			time.Sleep(100 * time.Millisecond)
			_, _ = master.Write([]byte(typed + "\n"))
		}()
		yes, err := p.Confirm("Enable linger?")
		if err != nil || yes != (typed == "y") {
			t.Fatalf("typed ahead y, then %q at the question: answered %v (%v)", typed, yes, err)
		}
	}
	for _, c := range []struct {
		ahead, typed string
		want         bool
	}{{"n\n", "", true}, {"\n", "n", false}} {
		master, tty := newPTY(t)
		con := newConsole(tty, tty, tty, func() {})
		p := &termPrompter{in: bufio.NewReader(con.in), out: con.out, interactive: true, flush: con.flush}
		if _, err := master.Write([]byte(c.ahead)); err != nil {
			t.Fatal(err)
		}
		time.Sleep(100 * time.Millisecond)
		go func() {
			buf := make([]byte, 4096)
			var seen strings.Builder
			for !strings.Contains(seen.String(), "Keep Lem running? [Y/n]") {
				n, err := master.Read(buf)
				if err != nil {
					return
				}
				seen.Write(buf[:n])
			}
			time.Sleep(100 * time.Millisecond)
			_, _ = master.Write([]byte(c.typed + "\n"))
		}()
		yes, err := p.ConfirmDefaultYes("Keep Lem running?")
		if err != nil || yes != c.want {
			t.Fatalf("typed ahead %q, then %q at the question: answered %v (%v)", c.ahead, c.typed, yes, err)
		}
	}
}

// lineByLine gives one line per Read, as a person typing after each
// question does (what is buffered before a question is discarded).
type lineByLine struct{ lines []string }

func (r *lineByLine) Read(b []byte) (int, error) {
	for len(r.lines) > 0 && r.lines[0] == "" {
		r.lines = r.lines[1:]
	}
	if len(r.lines) == 0 {
		return 0, io.EOF
	}
	n := copy(b, r.lines[0])
	r.lines[0] = r.lines[0][n:]
	return n, nil
}

func TestConfirmDefaultYes(t *testing.T) {
	for _, c := range []struct {
		input string
		want  bool
		asked int
	}{
		{"\n", true, 1},
		{"  \n", true, 1},
		{"y\n", true, 1},
		{"YES\n", true, 1},
		{"n\n", false, 1},
		{"No\n", false, 1},
		{"maybe\ny\n", true, 2},
		{"maybe\n\n", true, 2},
		{"maybe\nn\n", false, 2},
		{"maybe\nsure\n", false, 2},
		{"", false, 1},        // Ctrl-D: the input ended, not an answer
		{"maybe\n", false, 2}, // ended at the second asking
	} {
		var out strings.Builder
		p := &termPrompter{in: bufio.NewReader(&lineByLine{lines: strings.SplitAfter(c.input, "\n")}), out: &out, interactive: true}
		yes, err := p.ConfirmDefaultYes("Keep Lem running?")
		if err != nil || yes != c.want {
			t.Errorf("%q: answered %v (%v), want %v", c.input, yes, err, c.want)
		}
		if n := strings.Count(out.String(), "Keep Lem running? [Y/n] "); n != c.asked {
			t.Errorf("%q: asked %d times, want %d:\n%s", c.input, n, c.asked, out.String())
		}
		if c.asked == 2 && !strings.Contains(out.String(), "Please answer y or n.") {
			t.Errorf("%q: re-asked without saying why:\n%s", c.input, out.String())
		}
	}
	var out strings.Builder
	p := &termPrompter{in: bufio.NewReader(strings.NewReader("\n")), out: &out, interactive: false}
	if yes, err := p.ConfirmDefaultYes("Keep Lem running?"); yes || err != nil || out.Len() != 0 {
		t.Fatalf("non-interactive answered %v (%v), printed %q", yes, err, out.String())
	}
	p = &termPrompter{in: bufio.NewReader(strings.NewReader("\n")), out: &out, interactive: true}
	if yes, _ := p.Confirm("Replace unit files you changed with the release's?"); yes || !strings.Contains(out.String(), "[y/N] ") {
		t.Fatalf("Confirm: Enter answered %v:\n%s", yes, out.String())
	}
}

func TestInterruptAtAQuestion(t *testing.T) {
	_, tty := newPTY(t)
	c := newConsole(tty, tty, tty, func() {})
	exited := make(chan int, 1)
	c.exit = func(code int) { exited <- code }

	ctx, cancel := context.WithCancel(context.Background())
	c.interruptOn(ctx)
	cancel()
	select {
	case code := <-exited:
		t.Fatalf("exit %d with no question waiting", code)
	case <-time.After(200 * time.Millisecond):
	}

	ctx, cancel = context.WithCancel(context.Background())
	defer cancel()
	c.interruptOn(ctx)
	go func() { _, _ = c.in.Read(make([]byte, 16)) }() // waits for an answer nobody types
	time.Sleep(100 * time.Millisecond)
	cancel()
	select {
	case code := <-exited:
		if code != 130 {
			t.Fatalf("exit %d", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Ctrl-C at a question did not end it")
	}
}

// A control plane with an honest browser behind it: the browser holds the secret it got from
// secret, which reads a line's token or the link the terminal showed.
type fakeEnrollCP struct {
	t         *testing.T
	srv       *httptest.Server
	mu        sync.Mutex
	started   int
	confirmed int
	start     *wire.EnrollmentStartRequest
	secret    func() (protocol.LinkSecret, bool)
}

func newFakeEnrollCP(t *testing.T) *fakeEnrollCP {
	t.Helper()
	f := &fakeEnrollCP{t: t}
	mux := http.NewServeMux()
	write := func(w http.ResponseWriter, code int, v any) {
		b, err := wire.Encode(wire.ChanHTTP, v)
		if err != nil {
			t.Errorf("encode: %v", err)
		}
		w.WriteHeader(code)
		_, _ = w.Write(b)
	}
	problem := func(w http.ResponseWriter, code string) {
		p, _ := wire.NewProblem(code)
		write(w, p.Status, p)
	}
	mux.HandleFunc("POST /v1/enrollments", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		v, err := wire.Decode(wire.ChanHTTP, "enrollment.start.request", body)
		if err != nil {
			problem(w, "bad_request")
			return
		}
		f.mu.Lock()
		f.started++
		f.start = v.(*wire.EnrollmentStartRequest)
		f.mu.Unlock()
		write(w, http.StatusCreated, wire.EnrollmentStartResponse{
			EnrollmentID: "enr_1", DeviceCode: protocol.EncodeBase64URL(make([]byte, 32)),
			EnrollChallenge: protocol.EncodeBase64URL(make([]byte, 32)), ExpiresIn: 600, Interval: 1,
		})
	})
	mux.HandleFunc("POST /v1/enrollments/reply", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		start, secret := f.start, f.secret
		f.mu.Unlock()
		k, ok := secret()
		if !ok {
			problem(w, "authorization_pending")
			return
		}
		pub, _ := protocol.DecodeBase64URL(start.DevicePub)
		keys := append(append([]byte(nil), pub...), 0, 0, 0, 0, 0, 0)
		d := devicetest.New()
		rep, err := k.EnrolReply(keys, "Firefox on Linux", d.ID, d.Chain, protocol.LinkEnrol{MachineID: "m1", KeyVersion: 1, Owner: "u1", Tenant: "t1"})
		if err != nil {
			t.Error(err)
		}
		write(w, http.StatusOK, wire.LinkReplyResponse{MAC: protocol.EncodeBase64URL(rep.MAC), Sealed: protocol.EncodeBase64URL(rep.Sealed)})
	})
	mux.HandleFunc("POST /v1/enrollments/confirm", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.confirmed++
		f.mu.Unlock()
		anchor, _, _ := ed25519.GenerateKey(rand.Reader)
		write(w, http.StatusOK, wire.EnrollmentConfirmResponse{
			MachineID: "m1", KeyVersion: 1, Account: "a@example.com",
			Owner:           wire.Principal{Iss: f.srv.URL, Sub: "u1", Ten: "t1"},
			ContinuityToken: protocol.EncodeBase64URL(make([]byte, 32)),
			PermitAnchors:   []wire.Anchor{{Kid: "k1", Pub: protocol.EncodeBase64URL(anchor)}},
		})
	})
	f.srv = httptest.NewTLSServer(mux)
	t.Cleanup(f.srv.Close)
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: f.srv.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(tlstrust.CAFileEnv, ca)
	return f
}

// The browser that made a line.
func (f *fakeEnrollCP) line() string {
	var rid, s [16]byte
	_, _ = rand.Read(rid[:])
	_, _ = rand.Read(s[:])
	f.secret = func() (protocol.LinkSecret, bool) { k, err := protocol.NewLinkSecret(rid, s); return k, err == nil }
	return protocol.LinkToken(rid, s)
}

// The browser that opens the link the screen shows.
var shownLink = regexp.MustCompile(`/add#k=([A-Za-z0-9_-]{43})`)

func (f *fakeEnrollCP) fromScreen(screen func() string) {
	f.secret = func() (protocol.LinkSecret, bool) {
		m := shownLink.FindStringSubmatch(screen())
		if m == nil {
			return protocol.LinkSecret{}, false
		}
		raw, _ := protocol.DecodeBase64URL(m[1])
		k, err := protocol.NewShownLinkSecret([16]byte(raw[:16]), [16]byte(raw[16:]))
		return k, err == nil
	}
}

func (f *fakeEnrollCP) got() (started, confirmed int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.started, f.confirmed
}

// The returned function is what the terminal showed so far.
func screenOf(t *testing.T, master *os.File) func() string {
	t.Helper()
	var seen bytes.Buffer
	var mu sync.Mutex
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := master.Read(buf)
			mu.Lock()
			seen.Write(buf[:n])
			mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	return func() string {
		mu.Lock()
		defer mu.Unlock()
		return seen.String()
	}
}

func lemEnrollOn(t *testing.T, stdin io.Reader, openTTY func() (*os.File, error), args ...string) (int, string, string) {
	t.Helper()
	saved := ttyOpener
	ttyOpener = openTTY
	t.Cleanup(func() { ttyOpener = saved })
	var out, errb bytes.Buffer
	code := runEnroll(args, stdin, &out, &errb)
	return code, out.String(), errb.String()
}

// Under `curl … | sh` the link goes to the controlling terminal and nowhere else: not to the
// output a log or a pipe may keep.
func TestTheLinkGoesOnlyToTheTerminal(t *testing.T) {
	path := stateHome(t)
	cp := newFakeEnrollCP(t)
	master, tty := newPTY(t)
	cp.fromScreen(screenOf(t, master))
	code, out, stderr := lemEnrollOn(t, strings.NewReader(""), func() (*os.File, error) { return tty, nil }, "--cp", cp.srv.URL)
	if _, confirmed := cp.got(); code != 0 || confirmed != 1 || !cp.start.Shown {
		t.Fatalf("exit %d, %d confirms\n%s\n%s", code, confirmed, out, stderr)
	}
	if strings.Contains(out+stderr, "#k=") {
		t.Fatalf("the link left the terminal:\n%s\n%s", out, stderr)
	}
	if !strings.Contains(out, "Added to Lem by Firefox on Linux (") || !strings.Contains(out, "account a@example.com, as the service reports it.") ||
		!strings.Contains(out, "lem uninstall --purge-state") {
		t.Fatalf("who added it: %q", out)
	}
	if _, err := os.Stat(filepath.Join(path, "enrollment.json")); err != nil {
		t.Fatal("not enrolled")
	}
	if !strings.Contains(out, "curl -fsSL https://lem.gg/install.sh | sh") {
		t.Fatalf("after enrolling an uninstalled machine: %q", out)
	}
}

// With no terminal and no line, nothing starts and nothing is printed but the way on.
func TestWithoutATerminalALinkIsNotShown(t *testing.T) {
	for name, open := range map[string]func(t *testing.T) func() (*os.File, error){
		"no /dev/tty": func(*testing.T) func() (*os.File, error) {
			return func() (*os.File, error) { return nil, errors.New("ENXIO") }
		},
		"a file in its place": func(t *testing.T) func() (*os.File, error) {
			f, err := os.CreateTemp(t.TempDir(), "tty")
			if err != nil {
				t.Fatal(err)
			}
			return func() (*os.File, error) { return f, nil }
		},
	} {
		t.Run(name, func(t *testing.T) {
			path := stateHome(t)
			cp := newFakeEnrollCP(t)
			code, out, stderr := lemEnrollOn(t, strings.NewReader(""), open(t), "--cp", cp.srv.URL)
			if started, _ := cp.got(); code != exitEnrollPending || started != 0 || !strings.Contains(stderr, "run lem enroll in a terminal") {
				t.Fatalf("exit %d, %d starts\n%s\n%s", code, started, out, stderr)
			}
			if strings.Contains(out+stderr, "#k=") {
				t.Fatal("a link was printed")
			}
			if _, err := os.Stat(filepath.Join(path, devstate.KeyFile)); err == nil {
				t.Fatal("a key was made")
			}
		})
	}
}

// A line's token needs no terminal, and comes in the environment: as an argument it would be in
// every process listing while the enrollment waits, so an argument is refused before anything starts.
func TestALineNeedsNoTerminal(t *testing.T) {
	path := stateHome(t)
	cp := newFakeEnrollCP(t)
	tok := cp.line()
	noTTY := func() (*os.File, error) { return nil, errors.New("ENXIO") }
	if code, _, stderr := lemEnrollOn(t, strings.NewReader(""), noTTY, "--cp", cp.srv.URL, tok); code != 2 || !strings.Contains(stderr, "LEM_TOKEN") {
		t.Fatalf("a token as an argument: exit %d %q", code, stderr)
	}
	if started, _ := cp.got(); started != 0 {
		t.Fatal("started with a token from the arguments")
	}
	t.Setenv(tokenEnv, tok)
	code, out, stderr := lemEnrollOn(t, strings.NewReader(""), noTTY, "--cp", cp.srv.URL)
	if code != 0 || cp.start.Shown || !strings.Contains(out, "Added to Lem by Firefox on Linux (") {
		t.Fatalf("exit %d\n%s\n%s", code, out, stderr)
	}
	if _, err := os.Stat(filepath.Join(path, "enrollment.json")); err != nil {
		t.Fatal("not enrolled")
	}
}

// After a reconnection that was not finished, a bare lem enroll goes to the machine's own control plane.
func TestEnrollUsesTheKeptControlPlane(t *testing.T) {
	stateHome(t)
	cp := newFakeEnrollCP(t)
	lib := layoutFrom(environment()).Lib()
	if err := os.MkdirAll(lib, 0o700); err != nil {
		t.Fatal(err)
	}
	kept := filepath.Join(lib, "reconnect-to")
	if err := os.Symlink("elsewhere", kept); err != nil {
		t.Fatal(err)
	}
	enrollIt := func() (int, string, string) {
		t.Setenv(tokenEnv, cp.line())
		return lemEnrollOn(t, strings.NewReader(""), func() (*os.File, error) { return nil, errors.New("ENXIO") })
	}
	if code, out, stderr := enrollIt(); code != 1 || !strings.Contains(stderr, "--cp") || strings.Contains(out, "Enrolling") {
		t.Fatalf("unreadable: exit %d\n%s\n%s", code, out, stderr)
	}
	if err := os.Remove(kept); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(kept, []byte(cp.srv.URL+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, out, stderr := enrollIt()
	if _, confirmed := cp.got(); code != 0 || confirmed != 1 || !strings.Contains(out, "Enrolling this machine to "+cp.srv.URL+", kept from before it was removed") {
		t.Fatalf("exit %d\n%s\n%s", code, out, stderr)
	}
	if _, err := os.Lstat(kept); err == nil {
		t.Fatal("still kept once enrolled: a later enrollment would go there")
	}
}

func TestAfterEnrollHint(t *testing.T) {
	home := t.TempDir()
	l := install.LayoutFrom(map[string]string{"HOME": home})
	if h := afterEnrollHint(l); !strings.Contains(h, "install.sh | sh") {
		t.Fatalf("not installed: %q", h)
	}
	if err := os.MkdirAll(l.UnitDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(l.UnitDir(), "lem-engine.service"), []byte("[Unit]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if h := afterEnrollHint(l); h != "Start Lem Engine: systemctl --user enable --now lem-engine.service" {
		t.Fatalf("installed: %q", h)
	}
}
