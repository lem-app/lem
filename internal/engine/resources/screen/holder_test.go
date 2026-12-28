// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen_test

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// The emulator fails, where a test plants it, under the holder that keeps
// terminals in it: what a subscriber is sent afterwards is read here as the
// emulator's own snapshots, where a screen begun again and the screen as it
// was are different texts.

// Each test has a holder of its own, and one terminal in it or two.
var t1, t2 = resource.NewID(resource.PrefixTerminal, time.Now()), resource.NewID(resource.PrefixTerminal, time.Now())

type holder struct {
	t      *testing.T
	c      *ptyholder.Client
	pool   *screen.Pool
	home   string
	logged func() string
}

// serve is a holder inside the test whose terminals are in a pool the test
// plants failures in, and whose log it reads.
func serve(t *testing.T, lim screen.Limits) *holder {
	t.Helper()
	root, err := os.MkdirTemp("", "lh")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	pool := screen.NewPool(lim)
	var mu sync.Mutex
	var log strings.Builder
	cfg := ptyholder.Config{Socket: filepath.Join(root, "run", "holder.sock"),
		NewScreen: func(cols, rows uint16) (ptyholder.Screen, error) {
			s, err := pool.New(cols, rows)
			if err != nil {
				return nil, err
			}
			return s, nil
		},
		Logf: func(format string, args ...any) {
			mu.Lock()
			defer mu.Unlock()
			fmt.Fprintf(&log, format+"\n", args...)
		},
		Env: []string{"PATH=" + os.Getenv("PATH"), "PS1=$ ", "ENV="}}
	cfg.User.UID, cfg.User.Home, cfg.User.Shell = uint32(os.Getuid()), home, "/bin/sh"
	c, cancel := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- ptyholder.Serve(c, cfg) }()
	t.Cleanup(func() {
		cancel()
		if err := <-served; err != nil {
			t.Errorf("the holder: %v", err)
		}
		pool.Close()
	})
	h := &holder{t: t, c: &ptyholder.Client{Socket: cfg.Socket}, pool: pool, home: home,
		logged: func() string { mu.Lock(); defer mu.Unlock(); return log.String() }}
	h.soon("the holder to answer", func() bool { _, err := h.c.Hello(c); return err == nil })
	return h
}

func (h *holder) soon(what string, ok func() bool) {
	h.t.Helper()
	h.within(30*time.Second, what, ok)
}

func (h *holder) within(d time.Duration, what string, ok func() bool) {
	h.t.Helper()
	for end := time.Now().Add(d); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			h.t.Fatalf("waited for %s; the holder's log: %q", what, h.logged())
		}
	}
}

func (h *holder) create(id string) {
	h.t.Helper()
	if _, _, err := h.c.Create(context.Background(), id, "", 80, 24); err != nil {
		h.t.Fatalf("create: %v; the holder's log: %q", err, h.logged())
	}
}

func (h *holder) status(id string) (ptyholder.TermInfo, error) {
	_, ti, err := h.c.Status(context.Background(), id)
	return ti, err
}

// seen is what one subscriber was sent.
type seen struct {
	mu     sync.Mutex
	snaps  int
	snap   []byte // the last snapshot
	offset uint64 // the last snapshot's
	out    []byte // the output since the last snapshot, its last part
	since  uint64 // the output's bytes since the last snapshot
	cols   uint16
	rows   uint16
	exited bool
	err    error
	done   chan struct{}
}

func follow(v *ptyholder.View) *seen {
	s := &seen{done: make(chan struct{})}
	go func() {
		defer close(s.done)
		for {
			ev, err := v.Next()
			s.mu.Lock()
			switch {
			case err != nil:
				s.err = err
			case ev.Kind == ptyholder.EventSnapshot:
				s.snaps, s.snap, s.out = s.snaps+1, bytes.Clone(ev.Data), nil
				s.offset, s.since = ev.Offset, 0
				s.cols, s.rows = ev.Cols, ev.Rows
			case ev.Kind == ptyholder.EventOutput:
				s.since += uint64(len(ev.Data))
				if s.out = append(s.out, ev.Data...); len(s.out) > 1<<20 {
					s.out = bytes.Clone(s.out[len(s.out)-(64<<10):])
				}
			case ev.Kind == ptyholder.EventSize:
				s.cols, s.rows = ev.Cols, ev.Rows
			case ev.Kind == ptyholder.EventExit:
				s.exited = true
			}
			s.mu.Unlock()
			if err != nil || ev.Kind == ptyholder.EventExit {
				return
			}
		}
	}()
	return s
}

func (s *seen) get() seen {
	s.mu.Lock()
	defer s.mu.Unlock()
	return seen{snaps: s.snaps, snap: s.snap, offset: s.offset, out: bytes.Clone(s.out), since: s.since, cols: s.cols, rows: s.rows, exited: s.exited, err: s.err}
}

// has says whether the subscriber's terminal shows text: in its last
// snapshot or in the output since.
func (s *seen) has(text string) bool {
	g := s.get()
	return bytes.Contains(g.snap, []byte(text)) || bytes.Contains(g.out, []byte(text))
}

// subscribed waits until the terminal has n subscribers. An attach returns
// once it has been asked for, not once the holder has taken it: what a test
// does next would otherwise reach the terminal before the subscriber does.
func (h *holder) subscribed(id string, n int) {
	h.t.Helper()
	h.soon(fmt.Sprintf("the terminal to have %d subscribers", n), func() bool {
		ti, err := h.status(id)
		return err == nil && ti.Subscribers == n
	})
}

func (h *holder) viewer(id string) *seen {
	h.t.Helper()
	v, err := h.c.View(context.Background(), id)
	if err != nil {
		h.t.Fatalf("view: %v", err)
	}
	h.t.Cleanup(func() { v.Close() })
	return follow(v)
}

func (h *holder) typist(id string) (*ptyholder.Typist, *seen) {
	h.t.Helper()
	ty, err := h.c.Type(context.Background(), id)
	if err != nil {
		h.t.Fatalf("attach: %v", err)
	}
	h.t.Cleanup(func() { ty.Close() })
	s := follow(&ty.View)
	h.soon("the typist's first snapshot", func() bool { return s.get().snaps > 0 })
	return ty, s
}

// run types a command and waits for what it prints last; mark is never in
// the command as typed.
func (h *holder) run(ty *ptyholder.Typist, s *seen, command, mark string) {
	h.t.Helper()
	if err := ty.Input([]byte(command + "\n")); err != nil {
		h.t.Fatal(err)
	}
	h.soon(fmt.Sprintf("%q after %q", mark, command), func() bool { return bytes.Contains(s.get().out, []byte(mark)) })
}

// The pin, for the holder and the emulator together, of the control that an
// answer typed at the program never carries text someone chose. The planted
// attack: the library hands the host answers nobody asked for that hold a
// command and a line end, as it would if a release of it began to report a
// title or a directory. Through the holder such an answer is typed at the
// shell, which runs it. The control: the gate that holds answers to fixed
// forms keeps none of them, so the command never runs.
func TestForgedAnswerIsNotTypedAtTheShell(t *testing.T) {
	h := serve(t, screen.Limits{})
	made := filepath.Join(h.home, "typed-by-an-answer")
	forged := h.pool.ForgeAnswers("touch "+made+"\n", "\x1b]l;\n touch "+made+"\n\x1b\\", "\x1b[1;1R\ntouch "+made+"\n")
	h.create(t1)
	ty, s := h.typist(t1)
	// What the emulator kept for the program goes to it with the first
	// output the emulator reads.
	h.run(ty, s, `echo typed$((1))`, "typed1")
	h.run(ty, s, `echo typed$((2))`, "typed2")
	if forged() != 3 {
		t.Fatalf("%d answers were forged: the test shows nothing", forged())
	}
	if _, err := os.Stat(made); err == nil {
		t.Fatal("an answer the library forged was typed at the shell, which ran it")
	}
	// The way is open: an answer that was asked for is typed at the program.
	h.run(ty, s, `stty raw -echo min 0 time 20; printf '\033[6n'; dd 2>/dev/null | od -c; stty sane; echo typed$((3))`, "typed3")
	if out := string(s.get().out); !strings.Contains(out, "033   [") || !strings.Contains(out, "R") {
		t.Errorf("an answer that was asked for did not arrive: %q", out)
	}
}

// The library fails while a snapshot is made, or in the middle of a resize,
// and the terminal is begun again empty. The control: every subscriber, the
// ones that were reading all along too, is sent a snapshot of the screen
// begun again and nothing of the old one; what the program prints next
// reaches all of them, as it does a subscriber that attaches afterwards; and
// the log says that it happened and nothing of what the terminal showed.
func TestLibraryFailureGivesEverySubscriberTheNewScreen(t *testing.T) {
	for _, where := range []string{"snapshot", "resize"} {
		t.Run(where, func(t *testing.T) {
			h := serve(t, screen.Limits{})
			h.create(t1)
			ty, f := h.typist(t1)
			h.run(ty, f, `echo beforeCANARY$((1))`, "beforeCANARY1")
			early := h.viewer(t1)
			h.soon("the viewer's first snapshot", func() bool { return early.get().snaps == 1 })
			if !early.has("beforeCANARY1") {
				t.Fatalf("the screen did not hold what was printed: the test shows nothing: %q", early.get().snap)
			}
			hits := h.pool.FailAt(where, 1, true)
			var late *seen
			if where == "snapshot" {
				late = h.viewer(t1)
			} else if err := ty.Resize(100, 30); err != nil {
				t.Fatal(err)
			}
			h.soon("the library to fail where planted", func() bool { return hits() == 1 })
			h.soon("a snapshot of the new screen for those who had the old", func() bool { return f.get().snaps == 2 && early.get().snaps == 2 })
			if late == nil {
				late = h.viewer(t1)
			}
			h.soon("the late viewer's snapshot", func() bool { return late.get().snaps == 1 })
			subs := map[string]*seen{"the typist": f, "the viewer that was reading": early, "the viewer that came after": late}
			for name, s := range subs {
				if g := s.get(); g.err != nil || len(g.snap) == 0 || s.has("beforeCANARY") {
					t.Errorf("%s was sent, as the screen begun again, %q and then %q (%v)", name, g.snap, g.out, g.err)
				}
				if g := s.get(); where == "resize" && (g.cols != 100 || g.rows != 30) {
					t.Errorf("%s has a terminal of %dx%d", name, g.cols, g.rows)
				}
			}
			h.run(ty, f, `echo after$((2))`, "after2")
			subs["one attaching afterwards"] = h.viewer(t1)
			for name, s := range subs {
				h.soon(name+" to be shown what was printed next", func() bool { return s.has("after2") })
				if s.has("beforeCANARY") {
					t.Errorf("%s is shown the old screen: %q", name, s.get().snap)
				}
			}
			if a, b := f.get().snaps, early.get().snaps; a != 2 || b != 2 {
				t.Errorf("one failure cost the typist %d snapshots and the viewer %d", a-1, b-1)
			}
			if ti, err := h.status(t1); err != nil || ti.Lost || !ti.Running {
				t.Errorf("the terminal after the failure: %+v, %v", ti, err)
			}
			if log := h.logged(); !strings.Contains(log, "begun again empty") || strings.Contains(log, "CANARY") {
				t.Errorf("the holder's log: %q", log)
			}
		})
	}
}

// The emulator's own code, not its library, fails while a snapshot is made,
// in a resize, or while a terminal's scrollback is cut: the screen has ended
// and shows nothing more. The control: the terminal is lost and every
// subscriber is told so; no snapshot is made after the failure, and none is
// sent but the one each had and those the holder sent one that fell behind
// the flood before it, so no blank or old screen stands for the terminal;
// and the log says that it happened and nothing of what the terminal showed.
func TestEmulatorFailureLosesTheTerminalAndSaysSo(t *testing.T) {
	for _, where := range []string{"snapshot", "resize", "rebuild"} {
		t.Run(where, func(t *testing.T) {
			// A machine with room for little more than one terminal, so that a flood cuts
			// the terminal's own scrollback to make room.
			h := serve(t, screen.Limits{Terminal: 8 << 20, Machine: 12 << 20})
			h.create(t1)
			ty, f := h.typist(t1)
			h.run(ty, f, `echo beforeCANARY$((1))`, "beforeCANARY1")
			early := h.viewer(t1)
			h.soon("the viewer's first snapshot", func() bool { return early.get().snaps == 1 })
			hits, after := h.pool.FailAtAndCount(where, 1, false)
			subs := map[string]*seen{"the typist": f, "the viewer that was reading": early}
			switch where {
			case "snapshot":
				subs["the viewer that came as it failed"] = h.viewer(t1)
			case "resize":
				if err := ty.Resize(100, 30); err != nil {
					t.Fatal(err)
				}
			case "rebuild":
				// More than the terminal may hold: its scrollback is cut as it goes.
				if err := ty.Input([]byte("yes 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef | head -n 600000\n")); err != nil {
					t.Fatal(err)
				}
			}
			h.soon("the emulator to fail where planted", func() bool { return hits() == 1 })
			for name, s := range subs {
				select {
				case <-s.done:
				case <-time.After(30 * time.Second):
					t.Fatalf("%s was not told the terminal is lost; the holder's log: %q", name, h.logged())
				}
			}
			// Snapshots a subscriber was sent in place of output it fell behind on, by the flood,
			// before the failure: the holder counts each. Read once every subscriber has been
			// told, so that each such one is counted.
			st, err := h.c.Stats(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			for name, s := range subs {
				g := s.get()
				if g.err == nil || !strings.Contains(g.err.Error(), "the terminal is lost") {
					t.Errorf("%s was told %v", name, g.err)
				}
				if want := 1 + int(st.Resyncs); (name == "the viewer that came as it failed" && g.snaps != 0) || g.snaps > want {
					t.Errorf("%s was sent %d snapshots (%d sent for falling behind), the last %q", name, g.snaps, st.Resyncs, g.snap)
				}
			}
			h.soon("the terminal to be lost", func() bool { ti, err := h.status(t1); return err == nil && ti.Lost && !ti.Running })
			if v, err := h.c.View(context.Background(), t1); err == nil {
				s := follow(v)
				<-s.done
				v.Close()
				if g := s.get(); g.snaps != 0 {
					t.Errorf("a subscriber attaching to the lost terminal was sent the snapshot %q", g.snap)
				}
			}
			// None is made after the failure: no screen made then stands for the terminal.
			if n := after(); n != 0 {
				t.Errorf("%d snapshots were made after the failure", n)
			}
			h.soon("the log to say that the terminal is lost", func() bool { return strings.Contains(h.logged(), "the terminal is lost") })
			if log := h.logged(); strings.Contains(log, "CANARY") || strings.Contains(log, "0123456789abcdef") {
				t.Errorf("the holder's log: %q", log)
			}
		})
	}
}

// The library fails in the new instance a terminal is moved to while its
// scrollback is cut. That is not the terminal's failure: it stays where it
// was and is cut the next time. The control: no
// screen is begun again, the subscriber that reads has all of the output,
// and the log has nothing to say. A subscriber that falls behind the flood
// is sent the screen in place of what waited for it, as any is, failure or
// not: the holder counts each such snapshot, and the subscriber has all of
// the output from its last.
// What the screen holds afterwards is not looked at: it stays under the
// machine's limit whether or not a later cut is taken.
func TestFailedCutOfScrollbackCostsSubscribersNothing(t *testing.T) {
	// A machine with room for little more than one terminal, so that the flood cuts the
	// terminal's own scrollback to make room.
	h := serve(t, screen.Limits{Terminal: 8 << 20, Machine: 12 << 20})
	h.create(t1)
	ty, f := h.typist(t1)
	hits := h.pool.FailAt("rebuild", 3, true)
	const lines, line = 200000, "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	if err := ty.Input(fmt.Appendf(nil, "yes %s | head -n %d; echo flooded$((1))\n", line, lines)); err != nil {
		t.Fatal(err)
	}
	// Slow where every access to memory is watched for races.
	h.within(5*time.Minute, "the flood to end", func() bool { return f.has("flooded1") })
	var ti ptyholder.TermInfo
	var st ptyholder.Stats
	h.soon("the subscriber to have all of it", func() bool {
		var err, serr error
		ti, err = h.status(t1)
		st, serr = h.c.Stats(context.Background())
		g := f.get()
		return err == nil && serr == nil && g.offset+g.since == ti.Output && int64(g.snaps-1) == st.Resyncs
	})
	if hits() != 3 {
		t.Fatalf("the cut failed %d times of the 3 planted: the test shows nothing", hits())
	}
	if g := f.get(); st.ScreenRestarts != 0 || g.err != nil || ti.Output < lines*uint64(len(line)+2) {
		t.Errorf("%d screens were begun again, the subscriber: %v; %d bytes of output, the program wrote %d", st.ScreenRestarts, g.err, ti.Output, lines*(len(line)+2))
	}
	if ti.Lost || !ti.Running {
		t.Errorf("the terminal after the failures: %+v", ti)
	}
	if fresh := h.viewer(t1); true {
		h.soon("a snapshot afterwards", func() bool { return fresh.get().snaps == 1 })
		if !fresh.has("flooded1") {
			t.Errorf("a subscriber attaching afterwards is not shown the end of the output")
		}
	}
	if log := h.logged(); strings.Contains(log, "failed") {
		t.Errorf("the holder's log: %q", log)
	}
}

// A terminal's snapshot waits its turn among all terminals'. The planted
// case: every turn is taken, as by two terminals in the middle of long
// snapshots, when a viewer attaches to a third. The control: while that
// viewer waits, the third terminal's program is still read, its typist
// still sees the output, and its resize is still taken; the viewer is sent
// its snapshot once a turn is free.
func TestSnapshotWaitingItsTurnHoldsNothing(t *testing.T) {
	h := serve(t, screen.Limits{})
	h.create(t1)
	ty, f := h.typist(t1)
	h.run(ty, f, `echo up$((1))`, "up1")
	release := h.pool.HoldTurns()
	var once sync.Once
	defer once.Do(release)
	waiting := h.viewer(t1)
	h.subscribed(t1, 2)
	if waiting.get().snaps != 0 {
		t.Fatal("the viewer was sent a snapshot with no turn free: the test shows nothing")
	}
	if err := ty.Input([]byte("echo out$((3))\n")); err != nil {
		t.Fatal(err)
	}
	if err := ty.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	for end := time.Now().Add(30 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		g := f.get()
		if bytes.Contains(g.out, []byte("out3")) && g.cols == 100 && g.rows == 30 {
			break
		}
		if time.Now().After(end) {
			t.Fatalf("while another subscriber's snapshot waited its turn the typist was sent %q at %dx%d", g.out, g.cols, g.rows)
		}
	}
	if waiting.get().snaps != 0 {
		t.Error("the viewer was sent a snapshot made out of turn")
	}
	once.Do(release)
	h.soon("the viewer's snapshot once a turn is free", func() bool { return waiting.get().snaps == 1 })
	if g := waiting.get(); !waiting.has("out3") || g.cols != 100 || g.rows != 30 || g.err != nil {
		t.Errorf("the viewer is shown %q at %dx%d (%v)", g.snap, g.cols, g.rows, g.err)
	}
}

// A terminal's snapshot needs its turn among all terminals' and the terminal
// itself. The planted case: a terminal is kept inside its screen, as by a
// program that keeps it long in a write or a resize, while two of its
// subscribers are owed snapshots. The control: neither keeps a turn while it
// waits for the terminal, so another terminal's subscriber is sent its
// snapshot and that terminal's exit is told.
func TestTerminalThatCannotBeHadKeepsNoTurn(t *testing.T) {
	h := serve(t, screen.Limits{})
	h.create(t1)
	h.create(t2)
	stuck, fs := h.typist(t1)
	h.run(stuck, fs, `echo up$((1))`, "up1")
	other, fo := h.typist(t2)
	h.run(other, fo, `echo up$((2))`, "up2")
	entered, release := h.pool.HoldAt("resize")
	var once sync.Once
	defer once.Do(release)
	if err := stuck.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(10 * time.Second):
		t.Fatal("the resize never came to the screen: the test shows nothing")
	}
	owed := []*seen{h.viewer(t1), h.viewer(t1)}
	h.subscribed(t1, 3)
	for _, s := range owed {
		if s.get().snaps != 0 {
			t.Fatal("a snapshot was made of the terminal that is kept in its screen: the test shows nothing")
		}
	}
	attached := h.viewer(t2)
	h.soon("another terminal's snapshot while the first is kept in its screen", func() bool { return attached.has("up2") })
	if err := other.Input([]byte("exit\n")); err != nil {
		t.Fatal(err)
	}
	h.soon("another terminal's exit while the first is kept in its screen", func() bool { return fo.get().exited && attached.get().exited })
	for _, s := range owed {
		if s.get().snaps != 0 {
			t.Error("a snapshot was made of the terminal while it was kept in its screen")
		}
	}
	once.Do(release)
	for _, s := range owed {
		h.soon("the snapshots owed once the terminal can be had", func() bool { return s.get().snaps == 1 })
		if g := s.get(); !s.has("up1") || g.cols != 100 || g.rows != 30 || g.err != nil {
			t.Errorf("a subscriber of the terminal that was kept is shown %q at %dx%d (%v)", g.snap, g.cols, g.rows, g.err)
		}
	}
}

// The shell exits while a subscriber is owed a snapshot and every turn is
// taken. The control: the terminal waits for a turn holding nothing, so its
// status is told and a later attach is taken meanwhile; once a turn is free
// the subscriber is sent its last snapshot and then, like the typist, the
// exit.
func TestExitWaitingItsTurnHoldsNothing(t *testing.T) {
	h := serve(t, screen.Limits{})
	h.create(t1)
	ty, f := h.typist(t1)
	h.run(ty, f, `echo up$((1))`, "up1")
	release := h.pool.HoldTurns()
	var once sync.Once
	defer once.Do(release)
	owed := h.viewer(t1)
	// The viewer is the terminal's before the shell is told to exit: one that came after
	// the exit would be owed nothing, and the exit would wait for no turn.
	h.subscribed(t1, 2)
	if err := ty.Input([]byte("exit 3\n")); err != nil {
		t.Fatal(err)
	}
	h.soon("the status to say the shell has exited", func() bool { ti, err := h.status(t1); return err == nil && !ti.Running })
	later := h.viewer(t1)
	// Taken while the exit waits: the terminal is still there to attach to.
	h.subscribed(t1, 3)
	if g, l, ft := owed.get(), later.get(), f.get(); g.snaps != 0 || g.exited || g.err != nil || l.snaps != 0 || l.exited || l.err != nil || ft.exited {
		t.Fatalf("with no turn free the viewer was sent %d snapshots and the exit %v (%v), the later viewer %d and %v (%v), the typist the exit %v: the test shows nothing",
			g.snaps, g.exited, g.err, l.snaps, l.exited, l.err, ft.exited)
	}
	if ti, err := h.status(t1); err != nil || ti.Running || ti.Lost {
		t.Errorf("the status while the exit waits its turn: %+v, %v", ti, err)
	}
	once.Do(release)
	for name, s := range map[string]*seen{"the typist": f, "the viewer that was owed a snapshot": owed, "the viewer that came later": later} {
		select {
		case <-s.done:
		case <-time.After(20 * time.Second):
			t.Fatalf("%s was not told the exit; the holder's log: %q", name, h.logged())
		}
		if g := s.get(); !g.exited || g.err != nil {
			t.Errorf("%s was told %v, %v", name, g.exited, g.err)
		}
	}
	if g := owed.get(); g.snaps != 1 || !owed.has("up1") {
		t.Errorf("the viewer that was owed a snapshot was sent %d, the last %q", g.snaps, g.snap)
	}
}

// crowded is a holder with one terminal, in a pool where another has all the
// room to give there is and is busy until free: made as large as big, the
// first waits for it.
func crowded(t *testing.T) (h *holder, ty *ptyholder.Typist, f *seen, waits func() int, free func()) {
	t.Helper()
	h = serve(t, screen.Limits{Terminal: 16 << 20, Machine: 64 << 20})
	h.create(t1)
	ty, f = h.typist(t1)
	h.run(ty, f, `echo up$((1))`, "up1")
	waits, free, err := h.pool.KeepBusy(9 << 20)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(free)
	return h, ty, f, waits, free
}

const bigCols, bigRows = 500, 480

// The planted fault: a window is dragged, and each size it asks for waits for
// a terminal that stays busy. The control: whoever attaches meanwhile has the
// terminal's snapshot well before the two seconds after which the engine
// takes a terminal that shows nothing for gone (terminalGone).
func TestAttachmentBehindResizesThatWaitIsShownTheTerminal(t *testing.T) {
	h, ty, _, waits, _ := crowded(t)
	stop, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		for i := uint16(0); ; i++ {
			if ty.Resize(bigCols+i%2, bigRows) != nil {
				return
			}
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
			}
		}
	}()
	defer func() { close(stop); <-stopped }()
	h.soon("a resize to wait", func() bool { return waits() > 0 })
	var took []time.Duration
	for range 5 {
		// Four resizes on, the half second is over that the holder leaves between two viewers'
		// snapshots: what is timed is the resizes alone.
		next := waits() + 4
		h.soon("four more resizes to wait", func() bool { return waits() >= next })
		at := time.Now()
		s := h.viewer(t1)
		h.soon("the attachment's snapshot", func() bool { return s.get().snaps > 0 })
		took = append(took, time.Since(at))
	}
	slices.Sort(took)
	// The middle one of five: a busy machine may hold up one or two.
	if took[2] > 1500*time.Millisecond {
		t.Errorf("attachments behind resizes were shown the terminal after %v", took)
	}
}

// The planted fault: a terminal is asked to be larger than there is room for
// while the one that could give it stays busy. The control: it is refused,
// the terminal and its program have the size they had, and the next sizes
// are taken: a smaller one at once, and the same one once there is room.
func TestRefusedResizeKeepsTheSizeAndTheNextIsTaken(t *testing.T) {
	h, ty, f, waits, free := crowded(t)
	if err := ty.Resize(bigCols, bigRows); err != nil {
		t.Fatal(err)
	}
	h.soon("the resize to wait", func() bool { return waits() > 0 })
	s := h.viewer(t1)
	h.soon("the attachment's snapshot", func() bool { return s.get().snaps > 0 })
	if g := s.get(); g.cols != 80 || g.rows != 24 {
		t.Errorf("after the refusal the terminal is %dx%d", g.cols, g.rows)
	}
	h.run(ty, f, "stty size", "24 80")
	for _, size := range []struct{ cols, rows uint16 }{{100, 30}, {bigCols, bigRows}} {
		if size.cols == bigCols {
			free()
		}
		if err := ty.Resize(size.cols, size.rows); err != nil {
			t.Fatal(err)
		}
		h.soon(fmt.Sprintf("the size %dx%d", size.cols, size.rows), func() bool { g := f.get(); return g.cols == size.cols && g.rows == size.rows })
		h.run(ty, f, "stty size", fmt.Sprintf("%d %d", size.rows, size.cols))
	}
}
