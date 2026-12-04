// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/creack/pty"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/protocol"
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

// ADR-0005 §6.2 as amended: where the questions are asked and the answers
// read. stdin is read only when stdin and stdout are a terminal; otherwise
// only the controlling terminal; without one, nothing.
func TestConsoleSource(t *testing.T) {
	_, slave := newPTY(t)
	r, w := pipeFiles(t)
	noTTY := func() (*os.File, error) { return nil, errors.New("ENXIO") }

	// 1. stdin and stdout are a terminal: they are used, /dev/tty is not opened.
	opened := false
	c := openConsole(slave, slave, func() (*os.File, error) { opened = true; return nil, errors.New("x") })
	if !c.interactive || source(c) != io.Reader(slave) || opened {
		t.Fatalf("a terminal on stdin and stdout: interactive %v, opened /dev/tty %v", c.interactive, opened)
	}

	// 2. stdin a pipe (curl | sh), a controlling terminal: questions and
	// answers on it.
	_, tty := newPTY(t)
	c = openConsole(r, w, func() (*os.File, error) { return tty, nil })
	if !c.interactive || source(c) != io.Reader(tty) || c.out != io.Writer(tty) || c.tty != tty {
		t.Fatal("piped stdin with a controlling terminal: not asked on /dev/tty")
	}

	// 3. No controlling terminal (CI, ssh without -t, setsid): nothing is
	// read, not even stdin.
	stdin := strings.NewReader("yes\n")
	c = openConsole(stdin, w, noTTY)
	if c.interactive {
		t.Fatal("no terminal at all, yet interactive")
	}
	if b, _ := io.ReadAll(c.in); len(b) != 0 || stdin.Len() != len("yes\n") {
		t.Fatal("without a terminal the answers came from stdin")
	}

	// 4. /dev/tty that is not a terminal (a file in its place): refused,
	// and closed.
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

	// 5. stdin a terminal but stdout redirected, and no controlling
	// terminal: not interactive (the person would not see the approver).
	if c := openConsole(slave, w, noTTY); c.interactive {
		t.Fatal("a terminal on stdin only counted as a console")
	}

	// 6. stdin one terminal, stdout another (N3): not that pair; the
	// controlling terminal, or nothing.
	_, other := newPTY(t)
	opened = false
	if c := openConsole(slave, other, func() (*os.File, error) { opened = true; return nil, errors.New("ENXIO") }); c.interactive || !opened {
		t.Fatal("two different terminals on stdin and stdout counted as one console")
	}

	// 7. lem update and lem uninstall never reach the controlling terminal
	// (a script's </dev/null still means no); lem install does.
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

// source is the reader a console's answers come from.
func source(c *console) io.Reader {
	if a, ok := c.in.(*answerReader); ok {
		return a.r
	}
	return c.in
}

// SECURE: an installer question (linger, downgrade, a format change) asked
// on the terminal discards what was typed before it (S1): a "y" typed
// ahead (a second yes at the consent, a key pressed during the download)
// does not answer it unread.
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
			t.Fatalf("SECURE: typed ahead y, then %q at the question: answered %v (%v)", typed, yes, err)
		}
	}
	// The same for a question whose default is yes (linger): an "n" typed
	// ahead does not answer it, nor does a stray Enter.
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
			t.Fatalf("SECURE: typed ahead %q, then %q at the question: answered %v (%v)", c.ahead, c.typed, yes, err)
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

// ConfirmDefaultYes (the linger question): Enter is yes, n or no is no,
// anything else asks once more and is then no; a closed input or no
// terminal is no, never an assumed yes.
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
	// SECURE: without a terminal the default is not taken: no.
	var out strings.Builder
	p := &termPrompter{in: bufio.NewReader(strings.NewReader("\n")), out: &out, interactive: false}
	if yes, err := p.ConfirmDefaultYes("Keep Lem running?"); yes || err != nil || out.Len() != 0 {
		t.Fatalf("SECURE: non-interactive answered %v (%v), printed %q", yes, err, out.String())
	}
	// Confirm keeps its default of no.
	p = &termPrompter{in: bufio.NewReader(strings.NewReader("\n")), out: &out, interactive: true}
	if yes, _ := p.Confirm("Replace unit files you changed with the release's?"); yes || !strings.Contains(out.String(), "[y/N] ") {
		t.Fatalf("Confirm: Enter answered %v:\n%s", yes, out.String())
	}
}

// N5: Ctrl-C while a question waits on the terminal ends the process at
// once (status 130); a cancellation while nothing is asked does not.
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

// fakeEnrollCP answers the enrollment endpoints: approved at once by
// a@example.com; it records the device's decision.
type fakeEnrollCP struct {
	srv       *httptest.Server
	mu        sync.Mutex
	decisions []string
	started   int
}

func newFakeEnrollCP(t *testing.T) *fakeEnrollCP {
	t.Helper()
	f := &fakeEnrollCP{}
	mux := http.NewServeMux()
	write := func(w http.ResponseWriter, code int, v any) {
		b, err := wire.Encode(wire.ChanHTTP, v)
		if err != nil {
			t.Errorf("encode: %v", err)
		}
		w.WriteHeader(code)
		_, _ = w.Write(b)
	}
	mux.HandleFunc("POST /v1/enrollments", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.started++
		f.mu.Unlock()
		write(w, http.StatusCreated, wire.EnrollmentStartResponse{
			EnrollmentID: "enr_1", DeviceCode: protocol.EncodeBase64URL(make([]byte, 32)),
			UserCode: "BCDFGHJK", VerificationURI: f.srv.URL + "/enroll",
			EnrollChallenge: protocol.EncodeBase64URL(make([]byte, 32)), ExpiresIn: 600, Interval: 1,
		})
	})
	mux.HandleFunc("POST /v1/enrollments/exchange", func(w http.ResponseWriter, r *http.Request) {
		write(w, http.StatusOK, wire.EnrollmentExchangeResponse{
			EnrollmentID: "enr_1",
			Approver:     wire.Approver{Name: "A", Email: "a@example.com", EmailVerified: true, Issuer: "https://accounts.google.com"},
			Tenant:       wire.Tenant{ID: "t1", Name: "T"}, OwnerUserID: "u1",
		})
	})
	mux.HandleFunc("POST /v1/enrollments/confirm", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Decision string `json:"decision"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		f.mu.Lock()
		f.decisions = append(f.decisions, req.Decision)
		f.mu.Unlock()
		if req.Decision != protocol.DecisionAccept {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		anchor, _, _ := ed25519.GenerateKey(rand.Reader)
		write(w, http.StatusOK, wire.EnrollmentConfirmResponse{
			MachineID: "m1", KeyVersion: 1,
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

func (f *fakeEnrollCP) got() ([]string, int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.decisions...), f.started
}

// person types answer on the terminal once the consent question is on it;
// the returned function is what the terminal showed so far.
func person(t *testing.T, master *os.File, answer string) func() string {
	t.Helper()
	var seen bytes.Buffer
	var mu sync.Mutex
	go func() {
		buf := make([]byte, 4096)
		asked := false
		for {
			n, err := master.Read(buf)
			mu.Lock()
			seen.Write(buf[:n])
			now := strings.Contains(seen.String(), "Type yes to give this account control")
			mu.Unlock()
			if now && !asked {
				asked = true
				time.Sleep(100 * time.Millisecond)
				_, _ = master.Write([]byte(answer + "\n"))
			}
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

// lemEnrollOn runs lem enroll with stdin, and openTTY as the controlling
// terminal.
func lemEnrollOn(t *testing.T, stdin io.Reader, openTTY func() (*os.File, error), args ...string) (int, string, string) {
	t.Helper()
	saved := ttyOpener
	ttyOpener = openTTY
	t.Cleanup(func() { ttyOpener = saved })
	var out, errb bytes.Buffer
	code := runEnroll(args, stdin, &out, &errb)
	return code, out.String(), errb.String()
}

// SECURE: under `curl … | sh` (or `printf yes | lem enroll`) the consent
// is answered on the controlling terminal only: "yes" piped into stdin
// never confirms the approver; the person at the terminal does.
func TestConsentIsNeverReadFromPipedStdin(t *testing.T) {
	path := stateHome(t)
	cp := newFakeEnrollCP(t)
	master, tty := newPTY(t)
	person(t, master, "no")
	code, out, stderr := lemEnrollOn(t, strings.NewReader("yes\nyes\nyes\n"), func() (*os.File, error) { return tty, nil }, "--cp", cp.srv.URL)
	dec, _ := cp.got()
	if code != 1 || len(dec) != 1 || dec[0] != protocol.DecisionReject {
		t.Fatalf("SECURE: piped yes answered the consent: exit %d, decisions %v\n%s\n%s", code, dec, out, stderr)
	}
	if _, err := os.Stat(filepath.Join(path, "enrollment.json")); err == nil {
		t.Fatal("SECURE: enrolled though the person typed no")
	}

	// The same flow, the person types yes on the terminal: enrolled, and
	// the hint works verbatim.
	path = stateHome(t)
	cp = newFakeEnrollCP(t)
	master, tty = newPTY(t)
	screen := person(t, master, "yes")
	code, out, stderr = lemEnrollOn(t, strings.NewReader(""), func() (*os.File, error) { return tty, nil }, "--cp", cp.srv.URL)
	dec, _ = cp.got()
	if code != 0 || len(dec) != 1 || dec[0] != protocol.DecisionAccept {
		t.Fatalf("yes on the terminal: exit %d, decisions %v\n%s\n%s", code, dec, out, stderr)
	}
	if _, err := os.Stat(filepath.Join(path, "enrollment.json")); err != nil {
		t.Fatal("not enrolled")
	}
	time.Sleep(50 * time.Millisecond)
	if !strings.Contains(screen(), "a@example.com") {
		t.Fatal("the approver was not shown on the terminal the answer came from")
	}
	if !strings.Contains(out, "curl -fsSL https://lem.gg/install.sh | sh") {
		t.Fatalf("after enrolling an uninstalled machine: %q", out)
	}
}

// SECURE: no terminal at all (CI, ssh without -t, setsid): whatever stdin
// holds, enrollment does not start without --expect-issuer and
// --expect-account: no key, no request to the control plane.
func TestConsentNeedsATerminalOrTheExpectFlags(t *testing.T) {
	path := stateHome(t)
	cp := newFakeEnrollCP(t)
	code, _, stderr := lemEnrollOn(t, strings.NewReader("yes\n"), func() (*os.File, error) { return nil, errors.New("ENXIO") }, "--cp", cp.srv.URL)
	if _, started := cp.got(); code != 2 || started != 0 || !strings.Contains(stderr, "--expect-issuer and --expect-account") {
		t.Fatalf("SECURE: enrollment started without a terminal: exit %d, %d starts, %q", code, started, stderr)
	}
	if _, err := os.Stat(filepath.Join(path, devstate.KeyFile)); err == nil {
		t.Fatal("SECURE: a key was made without a terminal")
	}
	// A "terminal" that is a regular file: the same.
	f, err := os.CreateTemp(t.TempDir(), "tty")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString("yes\n"); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := lemEnrollOn(t, strings.NewReader("yes\n"), func() (*os.File, error) { return f, nil }, "--cp", cp.srv.URL); code != 2 {
		t.Fatalf("SECURE: a file as /dev/tty answered: exit %d", code)
	}
}

// After lem enroll, the next step works verbatim: on an installed machine
// (its engine unit is in place), start that unit.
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
