// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// soon is waitFor with a short limit, for what must happen at once or not at all.
func soon(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("after 5 s, still not: %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Through the command's own entry point: the holder takes a hangup and lives, and a program
// in a terminal starts with no signal ignored or blocked. A holder that ignored the hangup
// would hand that on to every shell, and no job could be ended by one.
func TestShellsStartWithDefaultSignals(t *testing.T) {
	h := startHolder(t, func(tc *testConfig) { tc.ViaMain = true })
	if err := h.cmd.Process.Signal(syscall.SIGHUP); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	if _, err := h.c.Hello(ctx(t)); err != nil {
		t.Fatalf("the holder after a hangup: %v", err)
	}
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	// A job of its own, as a command typed at the prompt is: the shell keeps some signals
	// ignored in what it runs inside itself.
	run(t, ty, f, `grep -E '^Sig(Ign|Blk)' /proc/self/status | tr -s '\n\t' '  '; echo s$((1))`, "s1")
	m := regexp.MustCompile(`SigBlk: (\w+) SigIgn: (\w+) s1`).FindStringSubmatch(f.shown())
	if m == nil {
		t.Fatalf("the program's signals: %q", f.shown())
	}
	for i, name := range []string{"blocked", "ignored"} {
		if n, err := strconv.ParseUint(m[i+1], 16, 64); err != nil || n != 0 {
			t.Errorf("a program in a terminal starts with signals %s: mask %s", name, m[i+1])
		}
	}
}

// The typist has a place no viewer can take.
func TestViewersCannotKeepTheTypistOut(t *testing.T) {
	h := startHolder(t, func(tc *testConfig) { tc.Limits.Subscribers = 4 })
	id := termID()
	h.create(id)
	for i := range 3 {
		c := hello(t, h.cfg.Socket, roleView, id)
		if typ, _, err := readFrame(c); err != nil || typ != msgSnap {
			t.Fatalf("viewer %d: frame %d, %v", i, typ, err)
		}
	}
	extra, err := h.c.View(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := extra.Next(); CodeOf(err) != CodeExhausted {
		t.Errorf("a viewer in the typist's place: %v", err)
	}
	ty, f := h.typist(id)
	run(t, ty, f, `echo in$((1))`, "in1")
	if ti := h.status(id); ti.Subscribers != 4 {
		t.Errorf("subscribers: %+v", ti)
	}
}

// Viewers that take nothing fill their own part of the terminal's bound and no more: the
// typist, which reads, is never made to fall behind for them. Its own queue is one a reader in
// step keeps under: the program is not held back for it. A machine too busy to run the typist's
// reader may make it fall behind for its own queue, as it would with no viewer at all: what
// counts is that it is never crowded out by the viewers' output.
func TestStalledViewersCostTheTypistNothing(t *testing.T) {
	lim := Limits{SubQueue: 1 << 20, TerminalQueue: 4 << 20}
	h := startHolder(t, func(tc *testConfig) { tc.Limits = lim })
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	for range 10 {
		hello(t, h.cfg.Socket, roleView, id)
	}
	want := flood(t, ty, 200000)
	total := h.settled(id, want, f)
	fresh := h.viewer(id)
	h.settled(id, want, f, fresh)
	st, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%+v", st)
	if st.TypistsCrowdedOut != 0 {
		t.Errorf("the typist fell behind %d times for the viewers (%d snapshots)", st.TypistsCrowdedOut, f.snapshots())
	}
	if st.QueuedPeakOfTerm > lim.TerminalQueue || st.QueuedPeakOfTerm < lim.SubQueue {
		t.Errorf("waiting for the terminal's subscribers: at most %d, bound %d", st.QueuedPeakOfTerm, lim.TerminalQueue)
	}
	c, hash := f.state()
	if fc, fh := fresh.state(); c != total || fc != total || hash != fh {
		t.Errorf("the typist has %d bytes with hash %x; a fresh snapshot %d with %x; the screen %d", c, hash, fc, fh, total)
	}
}

// A snapshot many times a subscriber's queue arrives whole while the program floods: what the
// program writes after it does not throw it away.
func TestSnapshotLargerThanAQueueArrivesWhole(t *testing.T) {
	pad := 3 << 20
	if onEmulator(t) {
		// The emulator's snapshot is as large as the megabyte of output before it makes it.
		pad = 512 << 10
	}
	lim := Limits{SubQueue: 128 << 10, ResyncGap: 300 * time.Millisecond}
	h := startHolder(t, func(tc *testConfig) { tc.Limits, tc.SnapshotPad = lim, pad })
	id := termID()
	h.create(id)
	first, err := h.c.Type(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	want := flood(t, first, 400000)
	pending := first.Pending()
	_ = first.Close()
	waitForTold(t, "the flood to start", func() bool { return h.status(id).Output > 1<<20 }, func() string {
		st, _ := h.c.Stats(ctx(t))
		return fmt.Sprintf(": the terminal %+v; %d bytes of the command not yet taken at the typist's close; %+v\n%s", h.status(id), pending, st, h.logText())
	})
	// The typist comes back in the middle of it, as after a page reload, with a viewer.
	began := time.Now()
	_, late := h.typist(id)
	v := h.viewer(id)
	total := h.settled(id, want, late, v)
	// A subscriber that falls behind is given a snapshot no more often than the gap allows,
	// and once more when the output stops.
	most := 2 * (int64(time.Since(began)/lim.ResyncGap) + 2)
	st, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%d bytes; %+v", total, st)
	if st.SnapshotsPeak < int64(pad) {
		t.Fatalf("no snapshot of %d bytes was on its way (%d): the test shows nothing", pad, st.SnapshotsPeak)
	}
	if n := late.snapshots(); n < 1 {
		t.Errorf("the typist was sent no snapshot")
	}
	if st.Resyncs > most {
		t.Errorf("%d snapshots were made for two subscribers that fell behind, in %v", st.Resyncs, time.Since(began))
	}
	lc, lh := late.state()
	if vc, vh := v.state(); lc != total || vc != total || lh != vh {
		t.Errorf("the typist has %d bytes with hash %x, the viewer %d with %x, the screen %d", lc, lh, vc, vh, total)
	}
}

// A program in the middle of a sequence too long to keep does not keep a subscriber out. After
// a short wait the subscriber is given the screen as it stood before the sequence, and nothing
// of the sequence; when the sequence has ended, a snapshot and the stream.
func TestAttachDuringAnUnfinishedSequence(t *testing.T) {
	h := startHolder(t, func(tc *testConfig) { tc.Limits.ResyncGap = 100 * time.Millisecond })
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `echo up$((1))`, "up1")
	// To the stand-in a line is a sequence: 400,000 digits and no end of line.
	if err := ty.Input([]byte("printf %0400000d 0; read x\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the long line", func() bool { return h.status(id).Output > 400000 })
	out := h.status(id).Output
	// Anyone who asks is told how much the program has begun and not ended.
	if ti := h.status(id); ti.Unfinished < 400000 || ti.Unfinished > ti.Output {
		t.Errorf("the sequence in progress is said to be %d bytes of %d", ti.Unfinished, ti.Output)
	}

	for name, attach := range map[string]func() *follower{
		"a viewer":            func() *follower { return h.viewer(id) },
		"the typist, again":   func() *follower { _, tf := h.typist(id); return tf },
		"a viewer, with them": func() *follower { return h.viewer(id) },
	} {
		s := attach()
		soon(t, name+" is given a snapshot", func() bool { return s.snapshots() >= 1 || s.failed() != nil })
		at, _ := s.state()
		if s.failed() != nil || at >= out-tailMax {
			t.Fatalf("%s: snapshot at %d of %d bytes (%v)", name, at, out, s.failed())
		}
		// The subscriber is told that what it has is not the terminal as it is now.
		if !s.isHeld() {
			t.Errorf("%s was given the screen from before the sequence, and not told so", name)
		}
		t.Cleanup(func() {
			if s.isHeld() {
				t.Errorf("%s is still told the screen is held, after the sequence ended", name)
			}
		})
		time.Sleep(300 * time.Millisecond)
		if now, _ := s.state(); now != at || s.snapshots() != 1 {
			t.Errorf("%s was sent %d bytes from inside the sequence, and %d snapshots", name, now-at, s.snapshots())
		}
		t.Cleanup(func() {
			if n := s.snapshots(); n != 2 {
				t.Errorf("%s: %d snapshots in all", name, n)
			}
		})
		defer func() {
			total := h.settled(id, out, f, s)
			fc, fh := f.state()
			if c, hsh := s.state(); c != total || fc != total || hsh != fh {
				t.Errorf("%s has %d bytes with hash %x; the subscriber that saw it all %d with %x", name, c, hsh, fc, fh)
			}
		}()
	}
	// The line ends: the terminal echoes the end of line that is typed.
	if err := ty.Input([]byte("\n")); err != nil {
		t.Fatal(err)
	}
	run(t, ty, f, `echo done$((1))`, "done1")
}

// Making a terminal waits for nothing under the holder's lock: while one create is stuck,
// as on a working directory that does not answer, the holder answers everything else.
func TestCreateDoesNotHoldTheHolder(t *testing.T) {
	root := newRoot(t)
	hold := filepath.Join(root, "hold")
	if err := os.WriteFile(hold, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	tc := baseConfig(root)
	tc.HoldScreens = hold
	h := launch(t, root, tc)
	h.waitUp()
	id := termID()
	made := make(chan error, 2)
	for range 2 {
		go func() {
			c, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			_, _, err := h.c.Create(c, id, "", 80, 24)
			made <- err
		}()
	}
	time.Sleep(300 * time.Millisecond)
	short, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, terms, err := h.c.List(short); err != nil || len(terms) != 0 {
		t.Errorf("list while a create is stuck: %v, %v", terms, err)
	}
	if _, err := h.c.Stats(short); err != nil {
		t.Errorf("stats while a create is stuck: %v", err)
	}
	if err := h.c.Close(short, termID()); err != nil {
		t.Errorf("close while a create is stuck: %v", err)
	}
	select {
	case err := <-made:
		t.Fatalf("the create did not wait: %v", err)
	default:
	}
	if err := os.Remove(hold); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := <-made; err != nil {
			t.Errorf("create: %v", err)
		}
	}
	// Two creates of one id at once made one terminal.
	if _, terms, err := h.c.List(ctx(t)); err != nil || len(terms) != 1 || terms[0].ID != id {
		t.Errorf("after the creates: %+v, %v", terms, err)
	}
}

// A failure to accept a connection that is not the listener's end passes: the holder, and
// every terminal, lives through running out of file descriptors.
func TestAcceptErrorsDoNotEndTheHolder(t *testing.T) {
	h := startHolder(t, func(tc *testConfig) { tc.NoFile = 48 })
	id := termID()
	h.create(id)
	var conns []net.Conn
	for range 120 {
		c, err := net.DialTimeout("unix", h.cfg.Socket, time.Second)
		if err != nil {
			break
		}
		conns = append(conns, c)
	}
	waitFor(t, "an accept to fail", func() bool {
		select {
		case <-h.done:
			t.Fatalf("the holder ended on a failed accept: %s", h.logText())
		default:
		}
		return strings.Contains(h.logText(), "holder: accept:")
	})
	time.Sleep(300 * time.Millisecond)
	select {
	case <-h.done:
		t.Fatalf("the holder ended on a failed accept: %s", h.logText())
	default:
	}
	for _, c := range conns {
		_ = c.Close()
	}
	waitFor(t, "the holder to answer again", func() bool {
		c, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_, ti, err := h.c.Status(c, id)
		return err == nil && ti.Running
	})
}

// A holder that speaks another version is neither "no holder" nor one to use: the client and
// the start function say so, start nothing beside it and leave it running.
func TestHolderOfAnotherVersion(t *testing.T) {
	root := newRoot(t)
	tc := baseConfig(root)
	tc.Version = Version + 1
	h := launch(t, root, tc)
	waitFor(t, "the other holder", func() bool {
		_, err := h.c.Hello(ctx(t))
		return errors.Is(err, ErrOtherVersion)
	})
	_, err := h.c.Hello(ctx(t))
	var ve *VersionError
	if !errors.As(err, &ve) || ve.Holder != Version+1 || CodeOf(err) != CodeVersion || errors.Is(err, ErrUnreachable) {
		t.Errorf("hello: %v", err)
	}
	if ty, err := h.c.Type(ctx(t), termID()); err != nil {
		t.Fatal(err)
	} else if _, err := ty.Next(); !errors.Is(err, ErrOtherVersion) {
		t.Errorf("attach: %v", err)
	}

	started := 0
	st := &Starter{Self: os.Args[0], Socket: tc.Socket, Wait: time.Second,
		Run: func(context.Context, []string) ([]byte, int, error) { started++; return nil, 0, nil }}
	if err := st.Ensure(ctx(t)); !errors.Is(err, ErrOtherVersion) || started != 0 {
		t.Errorf("the start function: %v, %d starts", err, started)
	}

	p := &Provider{Client: h.c, Ensure: st.Ensure, BootID: func() (string, error) { return "boot", nil }}
	if caps := p.Capabilities(ctx(t)); caps.Available || caps.Reason != otherVersion {
		t.Errorf("capabilities: %+v", caps)
	}
	_, err = p.Create(ctx(t), termID(), resource.TerminalSpec{Cols: 80, Rows: 24})
	var re *resource.Error
	if !errors.As(err, &re) || re.Message != otherVersion {
		t.Errorf("create: %v", err)
	}
	select {
	case <-h.done:
		t.Error("the other holder was ended")
	default:
	}
}

// A signal and a resize act at once, though input sent before them waits for a program that
// is not reading; and that input waits, none of it dropped, without the typist's connection
// being closed on it.
func TestSignalAndResizePassWaitingInput(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	marker := filepath.Join(h.root, "home", "interrupted")
	// A terminal that takes no more input than its own small buffer, and a program that reads
	// none of it.
	run(t, ty, f, `sh -c 'trap "touch `+marker+`; stty sane; exit 0" INT; stty raw -echo; echo armed$((1)); sleep 600 & wait'`, "armed1")
	pasted := make(chan error, 1)
	go func() { pasted <- ty.Input(bytes.Repeat([]byte("x"), 4<<20)) }()
	time.Sleep(500 * time.Millisecond)
	select {
	case err := <-pasted:
		t.Fatalf("4 MiB of input went to a program that reads none of it: %v", err)
	default:
	}
	if err := ty.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	soon(t, "the resize acts, ahead of the input that waits", func() bool { return h.status(id).Cols == 100 })
	if err := ty.Signal("INT"); err != nil {
		t.Fatal(err)
	}
	soon(t, "the signal acts, ahead of the input that waits", func() bool { _, err := os.Stat(marker); return err == nil })
	if err := f.failed(); err != nil {
		t.Errorf("the typist was cut off: %v", err)
	}
}

// A long paste arrives whole and in order at a program that reads slowly: the typist waits
// for the terminal, and nothing is cut.
func TestLongInputArrivesWhole(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	const size = 4 << 20
	paste := make([]byte, size)
	x := uint32(1)
	for i := range paste {
		x = x*1664525 + 1013904223
		paste[i] = byte(x >> 24)
	}
	want := fmt.Sprintf("%x", sha256.Sum256(paste))
	// The program reads nothing for a second, then all of it; what it read is told by its sum.
	run(t, ty, f, `stty raw -echo; echo armed$((1)); sleep 1; head -c `+strconv.Itoa(size)+` | sha256sum; stty sane; echo`, "armed1")
	start := time.Now()
	if err := ty.Input(paste); err != nil {
		t.Fatalf("the paste: %v", err)
	}
	if time.Since(start) < 500*time.Millisecond {
		t.Errorf("4 MiB went in %v to a program that read nothing for a second: it was not waited for", time.Since(start))
	}
	waitFor(t, "the program's sum of what it read", func() bool { return f.saw("  -") || f.failed() != nil })
	if !f.saw(want) || f.failed() != nil {
		t.Errorf("the program did not read what was pasted: want %s, shown %q (%v)", want, f.shown()[max(0, len(f.shown())-200):], f.failed())
	}
}

// A shell's environment is the user's and not the holder's service: home and name are the
// account's, and nothing the service manager set for the holder is passed on.
func TestShellEnvironment(t *testing.T) {
	manager := []string{"INVOCATION_ID=0123", "JOURNAL_STREAM=8:1234", "SYSTEMD_EXEC_PID=77", "MANAGERPID=1",
		"NOTIFY_SOCKET=/run/notify", "LISTEN_FDS=1", "LISTEN_PID=77", "XPC_SERVICE_NAME=gg.lem.holder", "XPC_FLAGS=0x0"}
	h := startHolder(t, func(tc *testConfig) {
		tc.ViaMain, tc.UserName = true, "lemuser"
		tc.Env = append([]string{"HOME=/not/the/home", "USER=other", "LOGNAME=other", "OLDPWD=/somewhere", "LEM_KEPT=yes"}, manager...)
	})
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `echo "[$(env | sort | tr '\n' ' ')]" e$((1))`, "e1")
	env := f.shown()
	home, _ := filepath.EvalSymlinks(h.cfg.Home)
	for _, want := range []string{" HOME=" + h.cfg.Home + " ", " USER=lemuser ", " LOGNAME=lemuser ", " LEM_KEPT=yes ",
		" TERM=xterm-256color ", " SHELL=/bin/sh ", " PWD=" + home + " "} {
		if !strings.Contains(env, want) && !strings.Contains(env, "["+want[1:]) {
			t.Errorf("the shell's environment lacks %q:\n%s", want, env)
		}
	}
	for _, kv := range append(manager, "USER=other", "LOGNAME=other", "HOME=/not/the/home", "OLDPWD=/somewhere") {
		name, _, _ := strings.Cut(kv, "=")
		if strings.Contains(env, kv) || (strings.Contains(env, " "+name+"=") && name != "HOME" && name != "USER" && name != "LOGNAME") {
			t.Errorf("the shell's environment has %s:\n%s", name, env)
		}
	}
}

// A screen that panics ends its own terminal, as lost, and no other; and what it panicked
// with, which is what the terminal showed, is in no log.
func TestScreenPanicEndsOneTerminal(t *testing.T) {
	h := startHolder(t, nil)
	bad, good := termID(), termID()
	h.create(bad)
	h.create(good)
	tyBad, fBad := h.typist(bad)
	tyGood, fGood := h.typist(good)
	run(t, tyBad, fBad, `echo shell=$$ up$((1))`, "up1")
	pid, _ := strconv.Atoi(regexp.MustCompile(`shell=(\d+) up1`).FindStringSubmatch(fBad.shown())[1])
	run(t, tyGood, fGood, `echo up$((1))`, "up1")

	if err := tyBad.Input([]byte("echo BREAK$((1))SCREEN\n")); err != nil {
		t.Fatal(err)
	}
	soon(t, "the terminal is lost", func() bool {
		select {
		case <-h.done:
			t.Fatalf("the holder ended with the screen: %s", h.logText())
		default:
		}
		_, ti, err := h.c.Status(ctx(t), bad)
		return err == nil && ti.Lost && !ti.Running
	})
	if status(h.status(bad)).State != resource.TermLost {
		t.Errorf("the resource manager would not see it as lost: %+v", h.status(bad))
	}
	<-fBad.done
	if CodeOf(fBad.failed()) != CodeInternal {
		t.Errorf("its subscriber: %v", fBad.failed())
	}
	waitFor(t, "its shell to be gone", func() bool { return !running(pid) })
	run(t, tyGood, fGood, `echo still$((1))`, "still1")
	if _, _, err := h.c.Create(ctx(t), termID(), "", 80, 24); err != nil {
		t.Errorf("a new terminal after one was lost: %v", err)
	}
	// Logged after the terminal is said to be lost: a status does not wait for a log.
	soon(t, "the log to say that the screen failed", func() bool { return strings.Contains(h.logText(), "its screen failed") })
	if s := h.logText(); strings.Contains(s, screenPanic) {
		t.Errorf("the holder's log:\n%s", s)
	}
}

// A subscriber is sent what the screen hands on, never what the program wrote: what the
// screen takes out, as it does a program's clipboard string, reaches no one, and every count
// is of the bytes handed on.
func TestOnlyWhatTheScreenHandsOnIsSent(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	v := h.viewer(id)
	// The terminal's echo of what is typed does not hold the marker; the program's output does.
	run(t, ty, f, `echo "kept<DROP$((1))>kept" o$((1))`, "o1")
	total := h.settled(id, 1, f, v)
	for name, s := range map[string]*follower{"the typist": f, "a viewer": v} {
		if s.saw(screenDrops) || !s.saw("keptkept o1") {
			t.Errorf("%s was sent what the screen took out: %q", name, s.shown())
		}
	}
	fresh := h.viewer(id)
	h.settled(id, total, f, v, fresh)
	_, fh := f.state()
	if c, hsh := fresh.state(); c != total || hsh != fh {
		t.Errorf("a fresh snapshot stands at %d with hash %x; the typist was sent %d with %x", c, hsh, total, fh)
	}
}

// A size the screen refuses changes nothing, and the typist that asked is told the size that
// was kept.
func TestResizeTheScreenRefuses(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	if err := ty.Resize(screenRefuses, 30); err != nil {
		t.Fatal(err)
	}
	soon(t, "the typist is told the size that was kept", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.sizes == 1 && f.cols == 80 && f.rows == 24
	})
	if ti := h.status(id); ti.Cols != 80 || ti.Rows != 24 {
		t.Errorf("after a refused resize: %+v", ti)
	}
	run(t, ty, f, `echo "size=$(stty size)" r$((1))`, "r1")
	if !f.saw("size=24 80") {
		t.Errorf("the program's terminal changed size: %q", f.shown())
	}
	// A size it takes still goes through.
	if err := ty.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	soon(t, "the next resize", func() bool { c, r := f.size(); return c == 100 && r == 30 })
}

// A screen that failed and began again empty no longer holds what its subscribers were sent:
// each is given a snapshot at once, whatever the wait between snapshots, and the terminal
// goes on. A screen that cannot go on ends its terminal as lost. Neither is logged with what
// the terminal showed.
func TestScreenFaults(t *testing.T) {
	h := startHolder(t, func(tc *testConfig) { tc.Limits.ResyncGap = time.Minute })
	id, other := termID(), termID()
	h.create(id)
	h.create(other)
	ty, f := h.typist(id)
	v := h.viewer(id)
	tyOther, fOther := h.typist(other)
	run(t, ty, f, `echo up$((1))`, "up1")
	if err := ty.Input([]byte("echo RESTART$((1))SCREEN\n")); err != nil {
		t.Fatal(err)
	}
	soon(t, "every subscriber is given a snapshot after the screen began again", func() bool {
		return f.snapshots() == 2 && v.snapshots() == 2
	})
	run(t, ty, f, `echo on$((1))`, "on1")
	total := h.settled(id, 1, f, v)
	fresh := h.viewer(id)
	h.settled(id, total, fresh)
	_, fh := f.state()
	_, vh := v.state()
	if _, hsh := fresh.state(); hsh != fh || hsh != vh {
		t.Errorf("after the restart the typist has hash %x, the viewer %x, a fresh snapshot %x", fh, vh, hsh)
	}
	if st, _ := h.c.Stats(ctx(t)); st.ScreenRestarts != 1 {
		t.Errorf("restarts counted: %+v", st)
	}
	if fOther.snapshots() != 1 {
		t.Errorf("another terminal's subscriber was sent %d snapshots", fOther.snapshots())
	}

	if err := ty.Input([]byte("echo END$((1))SCREEN\n")); err != nil {
		t.Fatal(err)
	}
	soon(t, "the terminal whose screen cannot go on is lost", func() bool {
		_, ti, err := h.c.Status(ctx(t), id)
		return err == nil && ti.Lost
	})
	<-f.done
	if CodeOf(f.failed()) != CodeInternal {
		t.Errorf("its subscriber: %v", f.failed())
	}
	run(t, tyOther, fOther, `echo still$((1))`, "still1")
	// Logged after the terminal is said to be lost: a status does not wait for a log.
	soon(t, "the log to say that the terminal is lost", func() bool { return strings.Contains(h.logText(), "the terminal is lost") })
	s := h.logText()
	if strings.Contains(s, screenRestarts) || strings.Contains(s, screenEnds) {
		t.Errorf("the holder's log holds what the terminal showed:\n%s", s)
	}
	if !strings.Contains(s, "begun again empty") {
		t.Errorf("the holder's log does not say what happened:\n%s", s)
	}
}

// A snapshot goes out in pieces a browser's connection can carry, each ending between two
// characters.
func TestSnapshotGoesOutInPieces(t *testing.T) {
	const pad = 200 << 10
	h := startHolder(t, func(tc *testConfig) { tc.SnapshotPad = pad })
	id := termID()
	h.create(id)
	c := hello(t, h.cfg.Socket, roleView, id)
	_ = c.SetReadDeadline(time.Now().Add(20 * time.Second))
	typ, body, err := readFrame(c)
	var head snapMsg
	if err != nil || typ != msgSnap || json.Unmarshal(body, &head) != nil || head.Bytes < pad {
		t.Fatalf("the snapshot's header: type %d, %s, %v", typ, body, err)
	}
	pieces := 0
	for got := 0; got < head.Bytes; pieces++ {
		typ, body, err := readFrame(c)
		if err != nil || typ != msgSnapData {
			t.Fatalf("piece %d: type %d, %v", pieces, typ, err)
		}
		if len(body) < 1 || len(body) > SnapshotPiece || !utf8.Valid(body) {
			t.Fatalf("piece %d: %d bytes, whole characters: %v", pieces, len(body), utf8.Valid(body))
		}
		got += len(body)
	}
	if pieces < pad/SnapshotPiece {
		t.Errorf("%d bytes in %d pieces", head.Bytes, pieces)
	}
}
