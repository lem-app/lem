// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// The tests run a real holder: this test binary, started again as one.
const holderEnv = "LEM_PTYHOLDER_TEST_CONFIG"

// The end of a pipe that a holder closes once its emulator is compiled: the first of ExtraFiles.
const compiledFD = 3

// Under the race detector on a loaded machine, a test that passes has taken 36 s.
const compileWait = 3 * time.Minute

type testConfig struct {
	Socket   string
	Home     string
	Shell    string
	Limits   Limits
	PeerUID  *int
	NoScreen bool
	// The screens are the emulator's own, within these limits, and not the stand-in's.
	Real    bool
	Screens screen.Limits
	// With Real: without the tests' account behind each snapshot, as the command runs it.
	Bare bool
	// Bytes added to every snapshot, so that one is as large as a real screen's.
	SnapshotPad int
	// The holder runs through the command's own entry point.
	ViaMain  bool
	UserName string
	// The protocol version the holder speaks, when not the build's.
	Version int
	// The holder answers as one from before guests' snapshots were kept apart.
	MixedGuests bool
	// The holder answers as one that cannot say whose a process is.
	NoWhose bool
	// The most file descriptors the holder may have.
	NoFile uint64
	// While this file is there, no screen is made: a create waits.
	HoldScreens string
	// The holder's own environment, added to the test's; not part of what the holder is told.
	Env []string `json:"-"`
}

// A test's own reader is sent every byte unless it is far behind: it reads in step with a
// program that the stand-in screen lets run at the PTY's own pace, and a test that would see
// a subscriber skip ahead sets a lag of its own.
const testLag = 8 << 20

func TestMain(m *testing.M) {
	// First: a probe runs in a terminal of a holder that was itself started by its variable.
	if to := os.Getenv(probeEnv); to != "" {
		os.Exit(probeMain(to))
	}
	if js := os.Getenv(holderEnv); js != "" {
		os.Exit(holderMain(js))
	}
	os.Exit(m.Run())
}

func holderMain(js string) int {
	var tc testConfig
	if err := json.Unmarshal([]byte(js), &tc); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	if tc.NoFile > 0 {
		if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &syscall.Rlimit{Cur: tc.NoFile, Max: tc.NoFile}); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 2
		}
	}
	var newScreen NewScreen
	if tc.Real {
		// Every pool of the process has what one compiled.
		screen.NewPool(tc.Screens).Warm()
		emulator, done := Emulator(tc.Screens)
		defer done()
		if newScreen = emulator; !tc.Bare {
			newScreen = countedScreens(emulator)
		}
	} else if !tc.NoScreen {
		newScreen = func(cols, rows uint16) (Screen, error) {
			for tc.HoldScreens != "" {
				if _, err := os.Stat(tc.HoldScreens); err != nil {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			return &standIn{cols: cols, rows: rows, hash: fnvInit, groundHash: fnvInit, pad: tc.SnapshotPad}, nil
		}
	}
	_ = os.NewFile(compiledFD, "compiled").Close()
	if tc.Limits.Lag == 0 {
		tc.Limits.Lag = testLag
	}
	acct := hostuser.Account{UID: uint32(os.Getuid()), Home: tc.Home, Shell: tc.Shell}
	adjust := func(cfg *Config) {
		cfg.Limits, cfg.peerUID, cfg.version, cfg.mixedGuests, cfg.noWhose = tc.Limits, tc.PeerUID, tc.Version, tc.MixedGuests, tc.NoWhose
	}
	if tc.ViaMain {
		return mainWith([]string{tc.Socket}, os.Stderr, newScreen,
			func(context.Context) (hostuser.Account, string, error) { return acct, tc.UserName, nil }, adjust)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM)
	defer stop()
	cfg := Config{Socket: tc.Socket, Logf: log.Printf, User: acct, UserName: tc.UserName, NewScreen: newScreen}
	adjust(&cfg)
	if err := Serve(ctx, cfg); err != nil {
		fmt.Fprintln(os.Stderr, "holder:", err)
		return 1
	}
	return 0
}

// standIn is no emulator. It keeps a count and a running hash of what it was written, so a
// test can tell whether a subscriber was sent every byte exactly once; and it takes a line for
// what a parser takes a sequence: it stands between sequences after each newline.
type standIn struct {
	cols, rows       uint16
	total, ground    uint64
	hash, groundHash uint64
	eff              screen.Effects
	pad              int
	fault            error
	out              []byte
	// The last of the text before ground, which its snapshot shows, as a screen does.
	shows []byte
}

// What the stand-in takes out of the output, as a screen does a program's clipboard string;
// a size it refuses; and the output at which it fails and goes on empty, or cannot go on.
const (
	screenDrops    = "<DROP1>"
	screenRefuses  = 999
	screenRestarts = "RESTART1SCREEN"
	screenEnds     = "END1SCREEN"
	// The output at which it hands on more than one frame can carry.
	screenGrows = "GROW1OUT"
)

var grown = bytes.Repeat([]byte("0123456789abcde\n"), (2*MaxFrame+MaxFrame/2)/16)

// What a screen that fails holds, and must not be seen again: the output that broke it.
const screenPanic = "BREAK1SCREEN"

const (
	fnvInit  uint64 = 14695981039346656037
	fnvPrime uint64 = 1099511628211
)

func fnv(h uint64, p []byte) uint64 {
	for _, b := range p {
		h = (h ^ uint64(b)) * fnvPrime
	}
	return h
}

var titleRe = regexp.MustCompile(`\x1b\]2;([^\x07]*)\x07`)

func (s *standIn) Write(p []byte) ([]byte, uint64) {
	if bytes.Contains(p, []byte(screenPanic)) {
		panic("the screen cannot take " + string(p))
	}
	if s.fault != nil && errors.Is(s.fault, screen.ErrEnded) {
		return nil, s.ground
	}
	switch {
	case bytes.Contains(p, []byte(screenEnds)):
		s.fault = fmt.Errorf("%w: at %q", screen.ErrEnded, p)
		return nil, s.ground
	case bytes.Contains(p, []byte(screenRestarts)):
		s.fault = fmt.Errorf("the screen was begun again at %q", p)
	}
	if bytes.Contains(p, []byte(screenDrops)) {
		s.eff.Clipboard = append(s.eff.Clipboard, []byte(screenDrops))
	}
	s.out = bytes.ReplaceAll(append(s.out[:0], p...), []byte(screenDrops), nil)
	if bytes.Contains(p, []byte(screenGrows)) {
		s.out = append(s.out, grown...)
	}
	p = s.out
	if i := bytes.LastIndexByte(p, '\n'); i >= 0 {
		s.groundHash = fnv(s.hash, p[:i+1])
		s.ground = s.total + uint64(i) + 1
		s.shows = append(s.shows, p[:i+1]...)
		s.shows = bytes.ToValidUTF8(s.shows[max(0, len(s.shows)-64):], nil)
	}
	s.hash = fnv(s.hash, p)
	s.total += uint64(len(p))
	if bytes.Contains(p, []byte("\x1b[5n")) {
		s.eff.Reply = append(s.eff.Reply, "\x1b[0n"...)
	}
	if m := titleRe.FindSubmatch(p); m != nil {
		t := string(m[1])
		s.eff.Title = &t
	}
	return p, s.ground
}

func (s *standIn) Fault() error { return s.fault }

func (s *standIn) Snapshot() []byte {
	// The rest is text of two-byte characters, begun at an odd place, so that a piece cut
	// anywhere but between characters is seen.
	b := fmt.Appendf(nil, "#snap %d %d\n%s", s.ground, s.groundHash, s.shows)
	if len(b)%2 == 0 {
		b = append(b, '.')
	}
	return append(b, bytes.Repeat([]byte("é"), s.pad/2)...)
}

func (s *standIn) Resize(cols, rows uint16) error {
	if cols == screenRefuses {
		return errors.New("no memory for a screen of that size")
	}
	s.cols, s.rows = cols, rows
	return nil
}

func (s *standIn) Effects() screen.Effects {
	e := s.eff
	s.eff = screen.Effects{}
	return e
}

func (s *standIn) Memory() uint64 { return 0 }
func (s *standIn) Close()         {}

type holderProc struct {
	t    *testing.T
	cmd  *exec.Cmd
	cfg  testConfig
	root string
	log  string
	c    *Client
	done chan struct{}
	// Ends when the holder has compiled its emulator, or is gone.
	compiled *os.File
}

// newRoot is a directory with a short path: a Unix socket's is limited to about a hundred bytes.
func newRoot(t *testing.T) string {
	t.Helper()
	root, err := os.MkdirTemp("", "lh")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	for _, d := range []string{"home", "tmp"} {
		if err := os.Mkdir(filepath.Join(root, d), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func baseConfig(root string) testConfig {
	return testConfig{Socket: filepath.Join(root, "run", "holder.sock"), Home: filepath.Join(root, "home"), Shell: "/bin/sh"}
}

// launch starts the holder and does not wait for it.
func launch(t *testing.T, root string, tc testConfig) *holderProc {
	t.Helper()
	js, _ := json.Marshal(tc)
	h := &holderProc{t: t, cfg: tc, root: root, log: filepath.Join(root, "holder.log"), c: &Client{Socket: tc.Socket}, done: make(chan struct{})}
	logf, err := os.OpenFile(h.log, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer logf.Close()
	h.cmd = exec.Command(os.Args[0])
	h.cmd.Env = append([]string{holderEnv + "=" + string(js), "HOME=" + tc.Home, "TMPDIR=" + filepath.Join(root, "tmp"),
		"PATH=" + os.Getenv("PATH"), "PS1=$ ", "ENV="}, tc.Env...)
	h.cmd.Dir = root
	h.cmd.Stdout, h.cmd.Stderr = logf, logf
	compiled, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	t.Cleanup(func() { _ = compiled.Close() })
	h.compiled, h.cmd.ExtraFiles = compiled, []*os.File{w}
	if err := h.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { _ = h.cmd.Wait(); close(h.done) }()
	t.Cleanup(h.stop)
	return h
}

func (h *holderProc) stop() {
	_ = h.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-h.done:
	case <-time.After(5 * time.Second):
		_ = h.cmd.Process.Kill()
		<-h.done
	}
	if s := h.logText(); strings.Contains(s, "WARNING: DATA RACE") {
		h.t.Errorf("a data race in the holder:\n%s", s)
	}
}

func (h *holderProc) logText() string {
	b, _ := os.ReadFile(h.log)
	return string(b)
}

func startHolder(t *testing.T, mod func(*testConfig)) *holderProc {
	t.Helper()
	root := newRoot(t)
	tc := baseConfig(root)
	tc.Real = onEmulator(t)
	if mod != nil {
		mod(&tc)
	}
	h := launch(t, root, tc)
	h.waitUp()
	return h
}

// waitUp returns once the holder answers and a create waits for no compiling, which takes
// seconds of processor time under the race detector: on a busy machine, more than a request's
// whole deadline.
func (h *holderProc) waitUp() {
	h.t.Helper()
	_ = h.compiled.SetReadDeadline(time.Now().Add(compileWait))
	if _, err := h.compiled.Read(make([]byte, 1)); errors.Is(err, os.ErrDeadlineExceeded) {
		h.t.Fatalf("the holder had not compiled its emulator after %v:\n%s", compileWait, h.logText())
	}
	waitFor(h.t, "the holder to answer", func() bool {
		select {
		case <-h.done:
			h.t.Fatalf("the holder exited: %s", h.logText())
		default:
		}
		_, err := h.c.Hello(ctx(h.t))
		return err == nil
	})
}

func ctx(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	return c
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	waitForTold(t, what, ok, func() string { return "" })
}

// waitForTold is waitFor whose failure also says what told() finds then.
func waitForTold(t *testing.T, what string, ok func() bool, told func() string) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s%s", what, told())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func termID() string { return resource.NewID(resource.PrefixTerminal, time.Now()) }

func (h *holderProc) create(id string) TermInfo {
	h.t.Helper()
	_, ti, err := h.c.Create(ctx(h.t), id, "", 80, 24)
	if err != nil {
		// The log says why, and never what a terminal showed.
		h.t.Fatalf("create: %v\n%s", err, h.logText())
	}
	return ti
}

func (h *holderProc) status(id string) TermInfo {
	h.t.Helper()
	_, ti, err := h.c.Status(ctx(h.t), id)
	if err != nil {
		h.t.Fatalf("status: %v", err)
	}
	return ti
}

// follower rebuilds, from a subscription's events, the count and hash of the shell's output:
// the snapshot's, carried on by every byte after it.
type follower struct {
	mu          sync.Mutex
	count, hash uint64
	snaps       int
	held        bool
	cols, rows  uint16
	sizes       int
	title       string
	copies      []string
	text        []byte // the output since the last snapshot, its last part
	// How long it rests for each KiB it is sent, in nanoseconds: a subscriber that reads
	// slowly, at so many bytes a second whatever the size of what arrives at once.
	rest atomic.Int64
	// It takes a snapshot whole at once, and rests only for output.
	snapAtOnce atomic.Bool
	// The bytes it was sent as output, whatever snapshots came between.
	output uint64
	// The offset its first snapshot stood at: what the shell had printed before the
	// subscription began is in that snapshot and is never output.
	first uint64
	exit  *Event
	err   error
	done  chan struct{}
	// Snapshots of the screen alone and whole ones, and the bytes of each, from a counted
	// screen; the last whole one's text.
	screens, wholes         int
	screenBytes, wholeBytes int
	lastWhole, lastSnap     []byte
	// Each whole snapshot as it came: when, its size, and the output before it.
	wholeLog []wholeSeen
	// Its last snapshot was the screen alone: history is owed to it.
	lastScreen bool
}

type wholeSeen struct {
	at     time.Time
	n      int
	output uint64
}

func follow(v *View) *follower {
	f := &follower{done: make(chan struct{})}
	go func() {
		defer close(f.done)
		for {
			ev, err := v.Next()
			f.mu.Lock()
			if err != nil {
				f.err = err
				f.mu.Unlock()
				return
			}
			switch ev.Kind {
			case EventSnapshot:
				g, hsh, ok := snapAccount(ev.Data)
				if !ok || g != ev.Offset {
					f.err = fmt.Errorf("a snapshot of %d bytes at offset %d with the account %d, %v", len(ev.Data), ev.Offset, g, ok)
					f.mu.Unlock()
					return
				}
				if f.snaps == 0 {
					f.first = g
				}
				f.count, f.hash, f.text = g, hsh, nil
				f.cols, f.rows, f.title, f.held = ev.Cols, ev.Rows, ev.Title, ev.Held
				f.snaps++
				f.lastSnap = ev.Data
				if bytes.Contains(ev.Data, []byte(screenMark)) {
					f.screens++
					f.screenBytes += len(ev.Data)
					f.lastScreen = true
				} else {
					f.lastScreen = false
					f.wholes++
					f.wholeBytes += len(ev.Data)
					f.lastWhole = ev.Data
					f.wholeLog = append(f.wholeLog, wholeSeen{at: time.Now(), n: len(ev.Data), output: f.output})
				}
			case EventOutput:
				f.hash = fnv(f.hash, ev.Data)
				f.count += uint64(len(ev.Data))
				f.output += uint64(len(ev.Data))
				f.text = append(f.text, ev.Data...)
				if len(f.text) > 1<<20 {
					f.text = append([]byte(nil), f.text[len(f.text)-(64<<10):]...)
				}
			case EventCopy:
				f.copies = append(f.copies, string(ev.Data))
			case EventSize:
				f.cols, f.rows = ev.Cols, ev.Rows
				f.sizes++
			case EventExit:
				f.exit = &ev
				f.mu.Unlock()
				return
			}
			f.mu.Unlock()
			if d := f.rest.Load(); d > 0 && !(ev.Kind == EventSnapshot && f.snapAtOnce.Load()) {
				time.Sleep(time.Duration(d) * time.Duration(len(ev.Data)) / 1024)
			}
		}
	}()
	return f
}

func (f *follower) state() (count, hash uint64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.count, f.hash
}

func (f *follower) saw(s string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return bytes.Contains(f.text, []byte(s))
}

// hasAll says that it has the terminal's total bytes and is to be sent no other snapshot. One that
// was sent the screen alone is owed one more, and what the shell printed after that one's offset
// comes behind it: its count goes back for a moment.
func (f *follower) hasAll(total uint64) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.count == total && !f.lastScreen
}

// owesNothing says that its last snapshot was a whole one: it is owed no history.
func (f *follower) owesNothing() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return !f.lastScreen
}

func (f *follower) sawInSnapshot(s string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return bytes.Contains(f.lastSnap, []byte(s))
}

func (f *follower) shown() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return string(f.text)
}

func (f *follower) snapshots() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.snaps
}

func (f *follower) failed() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.err
}

// running says whether pid is a process that can still do anything: not gone, and not exited
// and waiting to be collected.
func running(pid int) bool {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return false
	}
	return runs(b)
}

// runs reads the state from a /proc/PID/stat line. Z is a process that has exited and waits to
// be collected, X one that is being collected: its line can still be read for a moment after
// its parent has waited for it, and a busy machine makes that moment longer.
func runs(stat []byte) bool {
	i := bytes.LastIndexByte(stat, ')')
	if i < 0 {
		return false
	}
	state := bytes.TrimSpace(stat[i+1:])
	return len(state) > 0 && !bytes.ContainsAny(state[:1], "ZXx")
}

func (f *follower) isHeld() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.held
}

func (f *follower) copied() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.copies)
}

func (f *follower) titled() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.title
}

func (f *follower) size() (uint16, uint16) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.cols, f.rows
}

func (h *holderProc) typist(id string) (*Typist, *follower) {
	h.t.Helper()
	ty, err := h.c.Type(ctx(h.t), id)
	if err != nil {
		h.t.Fatalf("attach: %v", err)
	}
	h.t.Cleanup(func() { _ = ty.Close() })
	return ty, h.joined(follow(&ty.View))
}

// joined waits for a subscriber's first snapshot. The holder cuts it a moment after the
// attach, and what the terminal printed before the cut is in the snapshot, not in the output
// a test looks through: a command typed at once could be answered where the test does not look.
func (h *holderProc) joined(f *follower) *follower {
	h.t.Helper()
	waitFor(h.t, "a subscriber's first snapshot", func() bool {
		select {
		case <-f.done:
			return true
		default:
			return f.snapshots() > 0
		}
	})
	return f
}

func (h *holderProc) viewer(id string) *follower {
	h.t.Helper()
	v, err := h.c.View(ctx(h.t), id)
	if err != nil {
		h.t.Fatalf("view: %v", err)
	}
	h.t.Cleanup(func() { _ = v.Close() })
	return h.joined(follow(v))
}

// run types a command and waits for what it prints last; mark never appears in the command as
// typed, so the terminal's echo of it is not taken for the answer.
func run(t *testing.T, ty *Typist, f *follower, command, mark string) {
	t.Helper()
	if err := ty.Input([]byte(command + "\n")); err != nil {
		t.Fatal(err)
	}
	// The mark may come as output or, to a subscriber that skipped ahead, in a snapshot.
	waitFor(t, fmt.Sprintf("%q after %q", mark, command), func() bool { return f.saw(mark) || f.sawInSnapshot(mark) })
}

func TestCreateTypeResizeExit(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	if ti := h.create(id); !ti.Running || ti.Cols != 80 || ti.Rows != 24 {
		t.Fatalf("created: %+v", ti)
	}
	ty, f := h.typist(id)
	waitFor(t, "the first snapshot", func() bool { c, r := f.size(); return c == 80 && r == 24 })

	// The login shell itself, with -l, on a terminal of the asked size, in the user's home.
	run(t, ty, f, `echo "args=$(tr '\0' ' ' </proc/$$/cmdline)" "size=$(stty size)" "cwd=$PWD" "term=$TERM" ready$((1))`, "ready1")
	home, _ := filepath.EvalSymlinks(h.cfg.Home)
	for _, want := range []string{"args=/bin/sh -l ", "size=24 80", "cwd=" + home, "term=xterm-256color"} {
		if !f.saw(want) {
			t.Errorf("the shell did not say %q; it said %q", want, f.shown())
		}
	}
	run(t, ty, f, `echo shell=$$ made$((1))`, "made1")
	shell := regexp.MustCompile(`shell=(\d+) made1`).FindStringSubmatch(f.shown())

	// Create is idempotent on id: the same shell.
	if ti := h.create(id); !ti.Running {
		t.Fatalf("second create: %+v", ti)
	}
	run(t, ty, f, `echo shell=$$ again$((1))`, "again1")
	if again := regexp.MustCompile(`shell=(\d+) again1`).FindStringSubmatch(f.shown()); shell == nil || again == nil || shell[1] != again[1] {
		t.Fatalf("a second create of the id made another shell: %s, %s", shell, again)
	}

	// A resize reaches the program and every subscriber; each side stays within 2 to 1000.
	v := h.viewer(id)
	if err := ty.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the size pushed to the viewer", func() bool { c, r := v.size(); return c == 100 && r == 30 })
	run(t, ty, f, `echo "size=$(stty size)" re$((1))`, "re1")
	if !f.saw("size=30 100") {
		t.Errorf("the program's terminal is not 100x30: %q", f.shown())
	}
	if err := ty.Resize(5000, 1); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the clamped size", func() bool { c, r := v.size(); return c == 1000 && r == 2 })
	if ti := h.status(id); ti.Cols != 1000 || ti.Rows != 2 {
		t.Errorf("status after an out-of-range resize: %+v", ti)
	}

	// The program's query is answered from the screen, and its title is kept for snapshots.
	run(t, ty, f, `printf '\033[5n\033]2;my title\007'; sleep 0.3; echo q$((1))`, "q1")
	waitFor(t, "the reply to the program's query, echoed by its terminal", func() bool { return f.saw("^[[0n") })
	// The reply waits in the terminal as the start of a line; the line is ended and thrown away.
	run(t, ty, f, "\necho past$((1))", "past1")
	late := h.viewer(id)
	waitFor(t, "a later snapshot with the title", func() bool { return late.titled() == "my title" })

	// The exit status is kept; the ended terminal takes no subscriber.
	if err := ty.Input([]byte("exit 7\n")); err != nil {
		t.Fatal(err)
	}
	for _, s := range []*follower{f, v, late} {
		<-s.done
		if s.exit == nil || s.exit.ExitCode == nil || *s.exit.ExitCode != 7 {
			t.Fatalf("a subscriber's last event: %+v, %v", s.exit, s.err)
		}
	}
	if ti := h.status(id); ti.Running || ti.ExitCode == nil || *ti.ExitCode != 7 {
		t.Fatalf("status after exit: %+v", ti)
	}
	if v2, err := h.c.View(ctx(t), id); err != nil {
		t.Fatal(err)
	} else if _, err := v2.Next(); CodeOf(err) != CodeNotFound {
		t.Errorf("attach to an ended terminal: %v", err)
	}
	if err := h.c.Close(ctx(t), id); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.c.Status(ctx(t), id); CodeOf(err) != CodeNotFound {
		t.Errorf("status of a closed terminal: %v", err)
	}
}

func TestCreateRefusals(t *testing.T) {
	h := startHolder(t, nil)
	file := filepath.Join(h.root, "home", "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name, id, cwd string
		cols, rows    uint16
	}{
		{"an id that is not a terminal's", "lem-x", "", 80, 24},
		{"one column", termID(), "", 1, 24},
		{"1001 rows", termID(), "", 80, 1001},
		{"a relative cwd", termID(), "home", 80, 24},
		{"a cwd that is not there", termID(), filepath.Join(h.root, "none"), 80, 24},
		{"a cwd that is a file", termID(), file, 80, 24},
	} {
		if _, _, err := h.c.Create(ctx(t), c.id, c.cwd, c.cols, c.rows); CodeOf(err) != CodeInvalid {
			t.Errorf("%s: %v", c.name, err)
		}
	}
	if _, terms, err := h.c.List(ctx(t)); err != nil || len(terms) != 0 {
		t.Errorf("refused creates left terminals: %v, %v", terms, err)
	}

	// A build without an emulator answers, says so, and creates nothing.
	bare := startHolder(t, func(tc *testConfig) { tc.NoScreen = true })
	if info, err := bare.c.Hello(ctx(t)); err != nil || info.Emulator || info.PID != bare.cmd.Process.Pid {
		t.Fatalf("hello of a holder without an emulator: %+v, %v", info, err)
	}
	if _, _, err := bare.c.Create(ctx(t), termID(), "", 80, 24); CodeOf(err) != CodeUnsupported {
		t.Errorf("create without an emulator: %v", err)
	}
}

func TestSignalAndClose(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `echo shell=$$ up$((1))`, "up1")
	pid, _ := strconv.Atoi(regexp.MustCompile(`shell=(\d+) up1`).FindStringSubmatch(f.shown())[1])

	// The signal goes to the foreground job, as the key would. The job says when it is there:
	// a signal sent before the shell has started it would reach the shell instead.
	run(t, ty, f, `sh -c 'echo in$((1)); exec sleep 600'; echo slept$((1))`, "in1")
	if err := ty.Signal("INT"); err != nil {
		t.Fatal(err)
	}
	run(t, ty, f, `echo back$((1))`, "back1")
	if f.saw("slept1") {
		t.Error("the sleep was not interrupted")
	}

	// Close ends everything of the terminal, hangup first and kill after: the shell, a job in
	// the background and the job in the foreground, each in a process group of its own and
	// each ignoring the hangup. Twice is no error.
	run(t, ty, f, `set -m; trap '' HUP; sleep 600 & echo job=$! j$((1))`, "j1")
	job, _ := strconv.Atoi(regexp.MustCompile(`job=(\d+) j1`).FindStringSubmatch(f.shown())[1])
	if err := ty.Input([]byte("sleep 601\n")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	if !running(job) || !running(pid) {
		t.Fatalf("before the close: shell %d running %v, job %d running %v", pid, running(pid), job, running(job))
	}
	for range 2 {
		if err := h.c.Close(ctx(t), id); err != nil {
			t.Fatal(err)
		}
	}
	if _, terms, _ := h.c.List(ctx(t)); len(terms) != 0 {
		t.Errorf("a closed terminal is still listed: %+v", terms)
	}
	waitFor(t, "the shell to be gone", func() bool { return !running(pid) })
	<-f.done
	deadline := time.Now().Add(3 * killGrace)
	for running(job) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if running(job) {
		t.Errorf("a job that ignores the hangup outlived its terminal (pid %d)", job)
		_ = syscall.Kill(job, syscall.SIGKILL)
	}
	if out, _ := exec.Command("ps", "-eo", "pid,sid,args").Output(); bytes.Contains(out, []byte("sleep 60")) {
		for _, l := range strings.Split(string(out), "\n") {
			if fl := strings.Fields(l); len(fl) > 2 && fl[1] == strconv.Itoa(pid) {
				t.Errorf("still in the closed terminal's session: %s", l)
			}
		}
	}
}

// lines makes the shell print n lines of a fixed width and returns how many bytes of output
// that is: the terminal adds a carriage return to each.
func flood(t *testing.T, ty *Typist, n int) uint64 {
	t.Helper()
	line := strings.Repeat("0123456789abcdef", 4)
	if err := ty.Input(fmt.Appendf(nil, "yes %s | head -n %d\n", line, n)); err != nil {
		t.Fatal(err)
	}
	return uint64(n) * uint64(len(line)+2)
}

// settled waits until the terminal's output has stopped growing past want and every follower
// has all of it; it returns the count. How long a flood takes is the machine's: what may take
// no longer than stuck is the next byte of it.
func (h *holderProc) settled(id string, want uint64, fs ...*follower) uint64 {
	h.t.Helper()
	const stuck = 30 * time.Second
	var last []uint64
	moved := time.Now()
	for {
		out := h.status(id).Output
		time.Sleep(50 * time.Millisecond)
		counts := []uint64{h.status(id).Output}
		all := out >= want && counts[0] == out
		for _, f := range fs {
			n, _ := f.state()
			counts = append(counts, n)
			all = all && f.hasAll(out)
		}
		if all {
			return out
		}
		if !slices.Equal(counts, last) {
			last, moved = counts, time.Now()
		} else if time.Since(moved) > stuck {
			h.t.Fatalf("%s: nothing new in %v: the terminal and its subscribers have %d bytes, of %d", id, stuck, counts, want)
		}
	}
}

// The snapshot and the stream after it are cut at one offset: whenever a subscriber joins,
// what it was sent adds up to exactly the shell's output.
func TestSnapshotAndStreamJoinAtOneOffset(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, first := h.typist(id)
	want := flood(t, ty, 60000)
	fs := []*follower{first}
	for range 12 {
		time.Sleep(15 * time.Millisecond)
		fs = append(fs, h.viewer(id))
	}
	total := h.settled(id, want, fs...)
	fs = append(fs, h.viewer(id))
	h.settled(id, want, fs...)
	_, hash := first.state()
	for i, f := range fs {
		if c, hsh := f.state(); c != total || hsh != hash || f.err != nil {
			t.Errorf("subscriber %d has %d bytes with hash %x, the first %d with %x (%v)", i, c, hsh, total, hash, f.err)
		}
	}
	if total < want || total > want+4096 {
		t.Errorf("the screen took %d bytes, the program wrote %d", total, want)
	}
}

func hello(t *testing.T, sock, role, id string) net.Conn {
	t.Helper()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	if _, err := c.Write(jsonFrame(msgHello, helloMsg{V: Version, Role: role, ID: id})); err != nil {
		t.Fatal(err)
	}
	return c
}

// A view subscription has no way to write. The client's type has no method for it; an engine
// that wrote the typist's messages on a viewer's connection anyway changes nothing and is
// refused.
func TestViewSubscriptionCannotTypeResizeOrSignal(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `echo shell=$$ up$((1))`, "up1")
	marker := filepath.Join(h.root, "home", "typed-by-a-viewer")
	// The foreground job is one a signal would end, and the file one that typing would make.
	if err := ty.Input([]byte("sleep 600; echo slept$((1))\n")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)

	for name, attack := range map[string][]byte{
		"input":  frame(msgInput, []byte("\x03touch "+marker+"\n")),
		"resize": jsonFrame(msgResize, sizeMsg{Cols: 132, Rows: 50}),
		"signal": jsonFrame(msgSignal, signalMsg{Name: "KILL"}),
	} {
		c := hello(t, h.cfg.Socket, roleView, id)
		if typ, _, err := readFrame(c); err != nil || typ != msgSnap {
			t.Fatalf("%s: the viewer's first frame: %d, %v", name, typ, err)
		}
		if _, err := c.Write(attack); err != nil {
			t.Fatal(err)
		}
		_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
		refused := false
		for {
			typ, body, err := readFrame(c)
			if err != nil {
				break
			}
			var e Error
			if typ == msgErr && json.Unmarshal(body, &e) == nil && e.Code == CodeRefused {
				refused = true
			}
		}
		if !refused {
			t.Errorf("%s on a view subscription was not refused", name)
		}
	}
	// Each attack had time to act: the connection was read to its end, which the holder
	// reaches only after the message.
	time.Sleep(300 * time.Millisecond)
	if _, err := os.Stat(marker); err == nil {
		t.Error("input on a view subscription reached the shell")
	}
	if ti := h.status(id); ti.Cols != 80 || ti.Rows != 24 || !ti.Running {
		t.Errorf("after the viewer's resize and signal: %+v", ti)
	}
	if f.saw("slept1") || f.saw("Killed") {
		t.Errorf("the foreground job was signalled by a viewer: %q", f.shown())
	}
	// The same messages from the typist do act, so the checks above can fail.
	if err := ty.Signal("INT"); err != nil {
		t.Fatal(err)
	}
	run(t, ty, f, "touch "+marker+"; echo t$((1))", "t1")
	if _, err := os.Stat(marker); err != nil {
		t.Errorf("the typist's input did not reach the shell: %v", err)
	}
}

// The socket's directory must be the user's and closed to all others, for the holder that
// listens and for the engine that connects.
func TestSocketDirectoryMustBePrivate(t *testing.T) {
	for _, mode := range []os.FileMode{0o755, 0o750, 0o701, 0o770} {
		root := newRoot(t)
		tc := baseConfig(root)
		dir := filepath.Dir(tc.Socket)
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, mode); err != nil {
			t.Fatal(err)
		}
		h := launch(t, root, tc)
		select {
		case <-h.done:
		case <-time.After(10 * time.Second):
			t.Fatalf("a holder runs in a directory of mode %v", mode)
		}
		if h.cmd.ProcessState.ExitCode() == 0 || !strings.Contains(h.logText(), "open to others") {
			t.Errorf("mode %v: exit %d, log %q", mode, h.cmd.ProcessState.ExitCode(), h.logText())
		}
		if _, err := os.Lstat(tc.Socket); err == nil {
			t.Errorf("mode %v: a socket was made", mode)
		}
	}

	// A directory that is a symlink to a private one is not the user's own directory.
	root := newRoot(t)
	tc := baseConfig(root)
	real := filepath.Join(root, "real")
	if err := os.Mkdir(real, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, filepath.Dir(tc.Socket)); err != nil {
		t.Fatal(err)
	}
	h := launch(t, root, tc)
	select {
	case <-h.done:
	case <-time.After(10 * time.Second):
		t.Fatal("a holder runs in a directory that is a symlink")
	}

	// Another user's directory, as far as one user can show it: the check is told the
	// directory's owner is not the user.
	if err := checkDir(filepath.Join(real, "holder.sock"), os.Geteuid()); err != nil {
		t.Fatalf("the user's own 0700 directory: %v", err)
	}
	if err := checkDir(filepath.Join(real, "holder.sock"), os.Geteuid()+1); err == nil {
		t.Error("a directory owned by another uid accepted")
	}

	// The engine's end: a directory opened up after the holder started is not connected to.
	up := startHolder(t, nil)
	if err := os.Chmod(filepath.Dir(up.cfg.Socket), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := up.c.Hello(ctx(t)); err == nil || !strings.Contains(err.Error(), "open to others") {
		t.Errorf("the client connected through a directory of mode 0755: %v", err)
	}
}

// The kernel's word on who connected is checked on every accept. One user cannot connect as
// another here, so the holder is told to expect another uid than the test's: the test's own
// connection is then a peer of another uid, and must get nothing.
func TestPeerOfAnotherUserIsRefused(t *testing.T) {
	other := os.Geteuid() + 1
	root := newRoot(t)
	tc := baseConfig(root)
	tc.PeerUID = &other
	h := launch(t, root, tc)
	waitFor(t, "the socket", func() bool { _, err := os.Stat(tc.Socket); return err == nil })
	// The holder closes on such a peer before it reads a byte, so the hello may already find
	// the connection closed: that, or an end with nothing to read, is the refusal. An answer
	// of any kind is not.
	c := dialUnix(t, tc.Socket)
	_, _ = c.Write(jsonFrame(msgHello, helloMsg{V: Version, Role: roleControl}))
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	var one [1]byte
	if n, err := c.Read(one[:]); n != 0 || err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("a peer of another uid was not shut out: read %d bytes, %v", n, err)
	}
	waitFor(t, "the refusal in the log", func() bool {
		return strings.Contains(h.logText(), fmt.Sprintf("refused a connection: peer uid %d", os.Geteuid()))
	})
	// The client checks the same of the holder it reaches.
	if uid, err := peerUID(dialUnix(t, tc.Socket)); err != nil || uid != os.Geteuid() {
		t.Errorf("the listener's uid as the client sees it: %d, %v", uid, err)
	}
}

func dialUnix(t *testing.T, sock string) *net.UnixConn {
	t.Helper()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c.(*net.UnixConn)
}

// What a terminal took and showed stays in memory and on the socket: not in the holder's log,
// not in the client's, not in any file the holder or the client made.
func TestTerminalContentsNeverReachDiskOrLog(t *testing.T) {
	var clientLog bytes.Buffer
	log.SetOutput(&clientLog)
	defer log.SetOutput(os.Stderr)

	h := startHolder(t, func(tc *testConfig) { tc.Limits.SubQueue = 64 << 10 })
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	// typedCANARY is in what is typed; shown...CANARY only in what the program prints.
	run(t, ty, f, `printf '\033]2;titleCANARY\007'; echo shown$((6*7))CANARY typedCANARY`, "shown42CANARY")
	if onEmulator(t) {
		// What only the emulator brings: a text the program copies, which leaves the holder
		// for the typist, and the refusals of a size no screen has memory for, of a terminal
		// that is there and of one that is not yet.
		copied := base64.StdEncoding.EncodeToString([]byte("copiedCANARY"))
		run(t, ty, f, `printf '\033]52;c;`+copied+`\007'; echo copied$((1))`, "copied1")
		waitFor(t, "the copy to reach the typist", func() bool { return slices.Contains(f.copied(), "copiedCANARY") })
		if err := ty.Resize(1000, 1000); err != nil {
			t.Fatal(err)
		}
		if _, _, err := h.c.Create(ctx(t), termID(), "", 1000, 1000); CodeOf(err) != CodeInvalid {
			t.Fatalf("a terminal of a size no screen has memory for: %v", err)
		}
		run(t, ty, f, `echo size=$(stty size | tr ' ' x)CANARY`, "size=24x80CANARY")
	}

	// Everything that makes the holder or the client speak: a refused message on a view, a
	// frame of an unknown type, a frame that is too long, a subscriber that falls behind, a
	// late snapshot, refused creates, an exit.
	v := hello(t, h.cfg.Socket, roleView, id)
	_, _ = v.Write(frame(msgInput, []byte("viewCANARY\n")))
	bad := hello(t, h.cfg.Socket, roleType, id)
	_, _ = bad.Write(frame(99, []byte("unknownCANARY")))
	long := hello(t, h.cfg.Socket, roleType, id)
	_, _ = long.Write(append([]byte{msgInput, 0x7f, 0xff, 0xff, 0xff}, "longCANARY"...))
	stalled := hello(t, h.cfg.Socket, roleView, id)
	_ = stalled
	want := flood(t, ty, 20000)
	h.settled(id, want, f)
	run(t, ty, f, `echo after$((1))CANARY`, "after1CANARY")
	late := h.viewer(id)
	waitFor(t, "the late snapshot", func() bool { return late.titled() == "titleCANARY" })
	if _, _, err := h.c.Create(ctx(t), "idCANARY", "/cwdCANARY", 80, 24); err == nil {
		t.Fatal("a bad create was taken")
	}
	// With an id that passes, the working directory is looked at and refused.
	for _, cwd := range []string{"/cwdCANARY", "cwdCANARY", filepath.Join(h.root, "home", "..", "cwdCANARY")} {
		if _, _, err := h.c.Create(ctx(t), termID(), cwd, 80, 24); CodeOf(err) != CodeInvalid {
			t.Fatalf("create in %s: %v", cwd, err)
		}
	}
	if err := ty.Input([]byte("exit 3\n")); err != nil {
		t.Fatal(err)
	}
	<-f.done
	_ = h.c.Close(ctx(t), id)
	h.stop()

	if s := h.logText(); strings.Contains(s, "CANARY") {
		t.Errorf("the holder's log holds terminal contents:\n%s", s)
	} else if !strings.Contains(s, "on a view subscription, refused") {
		t.Errorf("the holder's log does not show the refusal the test provoked:\n%s", s)
	}
	if strings.Contains(clientLog.String(), "CANARY") {
		t.Errorf("the client logged terminal contents:\n%s", clientLog.String())
	}
	err := filepath.WalkDir(h.root, func(p string, d os.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return err
		}
		b, err := os.ReadFile(p)
		if err == nil && bytes.Contains(b, []byte("CANARY")) {
			t.Errorf("%s holds terminal contents", p)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

// A flood of output: subscribers that take nothing cost a bounded number of bytes, the shell's
// output all reaches the screen, and a subscriber that reads is sent every byte, or a snapshot
// that stands for the ones it was not sent.
func TestOutputFloodStaysWithinTheBounds(t *testing.T) {
	// A snapshot is several times a subscriber's queue, as a real screen's is.
	pad := 1 << 20
	lim := Limits{SubQueue: 128 << 10, TerminalQueue: 320 << 10, MachineQueue: 512 << 10, Snapshots: 8 << 20}
	if onEmulator(t) {
		// The emulator's own snapshot of what the flood leaves is larger still, and is as
		// large as it is.
		pad, lim.Snapshots = 256<<10, 64<<20
	}
	h := startHolder(t, func(tc *testConfig) { tc.Limits, tc.SnapshotPad = lim, pad })
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	var want uint64
	if onEmulator(t) {
		// The emulator's snapshot of an empty terminal is a few hundred bytes, which a
		// connection takes whole though nobody reads it: the typist that never reads would
		// then pass for one that has everything, and the reader would follow it and not
		// the one that reads. With output behind it the first snapshot is the size the
		// stand-in's padding gives it.
		want = flood(t, ty, 20000)
		h.settled(id, want, f)
	}
	// Subscribers that read no further than their snapshot's head: two viewers and a typist. All
	// have one before the flood, the same: three of their own would leave no room for the reader's.
	for _, role := range []string{roleView, roleView, roleType} {
		if typ, _, err := readFrame(hello(t, h.cfg.Socket, role, id)); err != nil || typ != msgSnap {
			t.Fatalf("%s: frame %d, %v", role, typ, err)
		}
	}
	want += flood(t, ty, 150000)
	total := h.settled(id, want, f)
	fresh := h.viewer(id)
	h.settled(id, want, f, fresh)

	st, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%d bytes of output; %+v", total, st)
	if st.QueuedPeakOfTerm > lim.TerminalQueue || st.QueuedPeak > lim.MachineQueue {
		t.Errorf("more waited for subscribers than the bounds allow: %+v, bounds %+v", st, lim)
	}
	if st.QueuedPeakOfTerm < lim.SubQueue/2 {
		t.Errorf("the flood never filled a subscriber's queue (%d): the test shows nothing", st.QueuedPeakOfTerm)
	}
	if st.SnapshotsPeak > lim.Snapshots || st.SnapshotsPeak < int64(pad) {
		t.Errorf("snapshots on their way: at most %d, bound %d, one is %d", st.SnapshotsPeak, lim.Snapshots, pad)
	}
	if total < want || total > want+4096 {
		t.Errorf("the screen took %d bytes, the program wrote %d: output was dropped", total, want)
	}
	c, hash := f.state()
	if fc, fh := fresh.state(); c != total || fc != total || hash != fh {
		t.Errorf("the reading subscriber has %d bytes with hash %x; a fresh snapshot %d with %x; the screen %d", c, hash, fc, fh, total)
	}
}

// A typist that reads, but slower than the program writes, does not slow the program: it falls
// behind, is sent the screen as it stands, and ends with what a subscriber that kept up has. A
// viewer that reads fast is sent every byte beside it.
func TestSlowSubscriberSkipsAhead(t *testing.T) {
	h := startHolder(t, func(tc *testConfig) { tc.Limits = Limits{SubQueue: 64 << 10, Lag: 64 << 10} })
	id := termID()
	h.create(id)
	ty, err := h.c.Type(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	fast := h.viewer(id)
	want := flood(t, ty, 30000)
	var count, hash uint64
	snaps := 0
	for count < want {
		ev, err := ty.Next()
		if err != nil {
			t.Fatal(err)
		}
		switch ev.Kind {
		case EventSnapshot:
			count, hash, _ = snapAccount(ev.Data)
			snaps++
		case EventOutput:
			count += uint64(len(ev.Data))
			hash = fnv(hash, ev.Data)
			time.Sleep(2 * time.Millisecond)
		}
	}
	total := h.settled(id, want, fast)
	for count < total {
		ev, err := ty.Next()
		if err != nil {
			t.Fatal(err)
		}
		switch ev.Kind {
		case EventSnapshot:
			count, hash, _ = snapAccount(ev.Data)
			snaps++
		case EventOutput:
			count += uint64(len(ev.Data))
			hash = fnv(hash, ev.Data)
		}
	}
	st, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%d snapshots; %+v", snaps, st)
	if snaps < 2 {
		t.Errorf("the slow typist was sent every byte: the program waited for it")
	}
	if fc, fh := fast.state(); count != fc || hash != fh {
		t.Errorf("the slow typist has %d bytes with hash %x, the fast viewer %d with %x", count, hash, fc, fh)
	}
}

// A flood of terminals: no more than the bound are made, and their output together stays
// within the machine's bound however many subscribers stall.
func TestTerminalFloodStaysWithinTheBounds(t *testing.T) {
	const pad = 512 << 10
	// No wait between viewers' snapshots: here all of them are to be owed theirs at once.
	lim := Limits{Terminals: 6, SubQueue: 128 << 10, TerminalQueue: 256 << 10, MachineQueue: 400 << 10, Snapshots: 4 << 20,
		ViewerSnapshotGap: time.Millisecond}
	h := startHolder(t, func(tc *testConfig) { tc.Limits, tc.SnapshotPad = lim, pad })
	type one struct {
		id   string
		ty   *Typist
		f    *follower
		want uint64
	}
	var all []one
	for range lim.Terminals {
		id := termID()
		h.create(id)
		ty, f := h.typist(id)
		h.settled(id, uint64(len("$ ")), f)
		// Both have one snapshot, the same: two of their own would leave a stand-in's typist no room.
		for range 2 {
			if typ, _, err := readFrame(hello(t, h.cfg.Socket, roleView, id)); err != nil || typ != msgSnap {
				t.Fatalf("%s: a viewer's first frame %d, %v", id, typ, err)
			}
		}
		all = append(all, one{id: id, ty: ty, f: f})
	}
	if _, _, err := h.c.Create(ctx(t), termID(), "", 80, 24); CodeOf(err) != CodeExhausted {
		t.Errorf("a terminal past the bound: %v", err)
	}
	for i := range all {
		all[i].want = flood(t, all[i].ty, 20000)
	}
	for _, o := range all {
		total := h.settled(o.id, o.want)
		soonLive(t, h, o.id, o.f)
		if total < o.want || total > o.want+4096 {
			t.Errorf("%s: the screen took %d bytes, the program wrote %d", o.id, total, o.want)
		}
	}
	st, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%+v", st)
	if st.QueuedPeak > lim.MachineQueue || st.QueuedPeakOfTerm > lim.TerminalQueue {
		t.Errorf("more waited for subscribers than the bounds allow: %+v, bounds %+v", st, lim)
	}
	if st.QueuedPeak < lim.MachineQueue/2 {
		t.Errorf("the flood never neared the machine's bound (%d): the test shows nothing", st.QueuedPeak)
	}
	// Twelve stalled viewers are owed more snapshots than the bound: past it they wait. Each
	// terminal's first may pass it, up to twice the bound in all (Server.admit), and with a
	// slow machine's six floods at once more than one does.
	if st.SnapshotsPeak > 2*lim.Snapshots || (st.SnapshotsPeak < lim.Snapshots/2 && !onEmulator(t)) {
		t.Errorf("snapshots on their way: at most %d, bound %d", st.SnapshotsPeak, lim.Snapshots)
	}
}

func TestVersionAndRoles(t *testing.T) {
	h := startHolder(t, nil)
	c := dialUnix(t, h.cfg.Socket)
	_, _ = c.Write(jsonFrame(msgHello, helloMsg{V: Version + 1, Role: roleControl}))
	if err := reply(c, nil); CodeOf(err) != CodeVersion {
		t.Errorf("a hello of another version: %v", err)
	}
	c = dialUnix(t, h.cfg.Socket)
	_, _ = c.Write(jsonFrame(msgHello, helloMsg{V: Version, Role: "root"}))
	if err := reply(c, nil); CodeOf(err) != CodeInvalid {
		t.Errorf("a hello of an unknown role: %v", err)
	}
	c = dialUnix(t, h.cfg.Socket)
	_, _ = c.Write(frame(msgList, nil))
	if err := reply(c, nil); CodeOf(err) != CodeInvalid {
		t.Errorf("a connection that does not open with a hello: %v", err)
	}
	if ty, err := h.c.Type(ctx(t), termID()); err != nil {
		t.Fatal(err)
	} else if _, err := ty.Next(); CodeOf(err) != CodeNotFound {
		t.Errorf("attach to a terminal that is not there: %v", err)
	}
	// A second holder on the same socket leaves the first alone.
	second := launch(t, h.root, h.cfg)
	select {
	case <-second.done:
	case <-time.After(10 * time.Second):
		t.Fatal("a second holder runs on the same socket")
	}
	if _, err := h.c.Hello(ctx(t)); err != nil {
		t.Errorf("the first holder after a second was started: %v", err)
	}
}
