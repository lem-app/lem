// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// hooked is the stand-in with a test's hand on what a screen is asked.
type hooked struct {
	*standIn
	snapshot func()
	resize   func(cols, rows uint16) error
	closed   *atomic.Int32
	// The screen has no snapshot to give this time.
	none func() bool
}

func (h *hooked) Snapshot() []byte {
	if h.snapshot != nil {
		h.snapshot()
	}
	if h.none != nil && h.none() {
		return nil
	}
	return h.standIn.Snapshot()
}

func (h *hooked) Resize(cols, rows uint16) error {
	if h.resize != nil {
		if err := h.resize(cols, rows); err != nil {
			return err
		}
	}
	return h.standIn.Resize(cols, rows)
}

func (h *hooked) Close() {
	if h.closed != nil {
		h.closed.Add(1)
	}
}

func newStandIn(cols, rows uint16) *standIn {
	return &standIn{cols: cols, rows: rows, hash: fnvInit, groundHash: fnvInit}
}

// serveHere runs a holder inside the test, for what only a hand inside it can arrange. stop
// ends it and waits; it is also done when the test ends.
func serveHere(t *testing.T, mod func(*Config)) (h *holderProc, stop func()) {
	t.Helper()
	root := newRoot(t)
	cfg := Config{Socket: filepath.Join(root, "run", "holder.sock"),
		User:      hostuser.Account{UID: uint32(os.Getuid()), Home: filepath.Join(root, "home"), Shell: "/bin/sh"},
		NewScreen: func(cols, rows uint16) (Screen, error) { return newStandIn(cols, rows), nil },
		Env:       []string{"PATH=" + os.Getenv("PATH"), "PS1=$ ", "ENV="}, Limits: Limits{Lag: testLag}, Logf: log.Printf}
	if onEmulator(t) {
		emulator, done := Emulator(screen.Limits{})
		t.Cleanup(done)
		cfg.NewScreen = countedScreens(emulator)
	}
	if mod != nil {
		mod(&cfg)
	}
	c, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := Serve(c, cfg); err != nil {
			t.Errorf("the holder: %v", err)
		}
	}()
	var once sync.Once
	stop = func() { once.Do(func() { cancel(); <-done }) }
	t.Cleanup(stop)
	h = &holderProc{t: t, root: root, c: &Client{Socket: cfg.Socket}, done: done}
	waitFor(t, "the holder to answer", func() bool { _, err := h.c.Hello(ctx(t)); return err == nil })
	return h, stop
}

// pidShell is a login shell that leaves its process ID in a file as it starts and then
// ignores the hangup, so that only a kill ends it.
func pidShell(t *testing.T, root string) (shell, pids string) {
	t.Helper()
	shell, pids = filepath.Join(root, "shell"), filepath.Join(root, "pids")
	script := "#!/bin/sh\ntrap '' HUP\necho $$ >> " + pids + "\nexec sleep 600\n"
	if err := os.WriteFile(shell, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return shell, pids
}

func pidsIn(file string) []int {
	b, _ := os.ReadFile(file)
	var out []int
	for _, f := range strings.Fields(string(b)) {
		if pid, err := strconv.Atoi(f); err == nil {
			out = append(out, pid)
		}
	}
	return out
}

// A list of a session's processes is believed only while the shell has not been collected:
// after that the session's number may be any other session's, and nothing found under it is
// signalled, whether the shell was collected long ago or while the list was being made.
func TestSweepSignalsNothingOnceTheShellIsCollected(t *testing.T) {
	strangers := []proc{{pid: 4243, start: 7}, {pid: 4244, start: 8}}
	for name, during := range map[string]bool{"collected before the list": false, "collected while the list was made": true} {
		var signalled, groups []int
		tm := &term{pid: 4242, exited: make(chan struct{})}
		tm.srv = &Server{procs: procTable{
			list: func(sid int) ([]proc, bool) {
				if during {
					tm.life.Lock()
					tm.reaped = true
					tm.life.Unlock()
				}
				return strangers, true
			},
			signal: func(p proc, sid int, sigs ...syscall.Signal) bool { signalled = append(signalled, p.pid); return true },
			group:  func(pgid int, sig syscall.Signal) { groups = append(groups, pgid) },
		}}
		tm.reaped = !during
		if left, _, ours := tm.sweep(syscall.SIGKILL); left != 0 || ours || len(signalled) != 0 || len(groups) != 0 {
			t.Errorf("%s: %d taken for the terminal's; signalled %v and groups %v", name, left, signalled, groups)
		}
		if err := tm.signalTo("INT"); err != nil || len(groups) != 0 {
			t.Errorf("%s: a signal for the foreground job went to groups %v (%v)", name, groups, err)
		}
	}
	// While the shell is not collected, what is listed is the terminal's.
	var signalled []int
	tm := &term{pid: 4242, exited: make(chan struct{})}
	tm.srv = &Server{procs: procTable{
		list:   func(int) ([]proc, bool) { return strangers, true },
		signal: func(p proc, sid int, sigs ...syscall.Signal) bool { signalled = append(signalled, p.pid); return true },
	}}
	if left, listed, ours := tm.sweep(syscall.SIGKILL); left != 2 || !listed || !ours || len(signalled) != 2 {
		t.Errorf("with the shell not collected: %d left, listed %v, signalled %v", left, listed, signalled)
	}
}

// For as long as a terminal is being ended, its shell, though it has exited, is not
// collected: its number stays the session's, and what is found under it is the terminal's.
func TestTheShellIsNotCollectedWhileItsTerminalIsEnded(t *testing.T) {
	var mu sync.Mutex
	var shell int
	var seen, gone int
	procs := hostProcs
	procs.list = func(sid int) ([]proc, bool) {
		mu.Lock()
		watch := sid == shell
		mu.Unlock()
		if watch {
			// Long enough for a shell that has exited to be collected, were it not held back.
			time.Sleep(100 * time.Millisecond)
			_, err := os.Stat("/proc/" + strconv.Itoa(sid))
			mu.Lock()
			seen++
			if err != nil {
				gone++
			}
			mu.Unlock()
		}
		return sessionProcs(sid)
	}
	h, _ := serveHere(t, func(cfg *Config) { cfg.procs = &procs })
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	// The shell goes at the hangup; a job that only a kill ends keeps the terminal's end going
	// for its whole grace, with the shell exited all that while.
	run(t, ty, f, `set -m; (trap '' HUP; exec sleep 600) & echo shell=$$ job=$! j$((1))`, "j1")
	m := regexp.MustCompile(`shell=(\d+) job=(\d+) j1`).FindStringSubmatch(f.shown())
	pid, _ := strconv.Atoi(m[1])
	job, _ := strconv.Atoi(m[2])
	mu.Lock()
	shell = pid
	mu.Unlock()
	start := time.Now()
	if err := h.c.Close(ctx(t), id); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the job that ignores the hangup to be killed", func() bool { return !running(job) })
	waitFor(t, "the shell to be collected, after its terminal's end", func() bool {
		_, err := os.Stat("/proc/" + strconv.Itoa(pid))
		return err != nil
	})
	mu.Lock()
	defer mu.Unlock()
	if seen < 2 || gone != 0 {
		t.Errorf("of %d lists of the session made while the terminal was ended, %d found its shell collected (%v)", seen, gone, time.Since(start))
	}
}

// What a shell that exited by itself left running is left alone when its terminal is closed:
// nothing still names it for certain.
func TestJobsOfAShellThatExitedAreLeftAlone(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `trap '' HUP; sleep 600 & echo job=$! j$((1))`, "j1")
	job, _ := strconv.Atoi(regexp.MustCompile(`job=(\d+) j1`).FindStringSubmatch(f.shown())[1])
	t.Cleanup(func() { _ = syscall.Kill(job, syscall.SIGKILL) })
	if err := ty.Input([]byte("exit\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the shell to have exited", func() bool { return !h.status(id).Running })
	if !running(job) {
		t.Fatal("the job ended with its shell: the test shows nothing")
	}
	if err := h.c.Close(ctx(t), id); err != nil {
		t.Fatal(err)
	}
	time.Sleep(killGrace + time.Second)
	if !running(job) {
		t.Error("closing a terminal whose shell had exited killed what ran under the shell's old number")
	}
}

// A holder that is stopped does not return before everything of its terminals has ended: what
// outlived it would be left to nobody.
func TestStoppingHolderWaitsForItsTerminalsToEnd(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `set -m; trap '' HUP; sleep 600 & echo job=$! j$((1))`, "j1")
	job, _ := strconv.Atoi(regexp.MustCompile(`job=(\d+) j1`).FindStringSubmatch(f.shown())[1])
	t.Cleanup(func() { _ = syscall.Kill(job, syscall.SIGKILL) })
	_ = h.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-h.done:
	case <-time.After(5 * killGrace):
		t.Fatal("the holder did not stop")
	}
	if running(job) {
		t.Errorf("the holder stopped while a job of its terminal still ran (pid %d)", job)
	}
}

// Without a list of the session's processes, the shell's group and the foreground job's are
// what a close reaches.
func TestCloseWithoutAProcessList(t *testing.T) {
	procs := hostProcs
	procs.list = func(int) ([]proc, bool) { return nil, false }
	h, _ := serveHere(t, func(cfg *Config) { cfg.procs = &procs })
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `set -m; echo shell=$$ s$((1))`, "s1")
	shell, _ := strconv.Atoi(regexp.MustCompile(`shell=(\d+) s1`).FindStringSubmatch(f.shown())[1])
	if err := ty.Input([]byte("sh -c 'echo fg=$$ f$((1)); exec sleep 600'\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the foreground job", func() bool { return f.saw("f1") })
	fg, _ := strconv.Atoi(regexp.MustCompile(`fg=(\d+) f1`).FindStringSubmatch(f.shown())[1])
	if err := h.c.Close(ctx(t), id); err != nil {
		t.Fatal(err)
	}
	soon(t, "the shell and the foreground job to end", func() bool { return !running(shell) && !running(fg) })
}

// Where a shell's exit cannot be seen without collecting it, closing its terminal still ends
// the shell, whichever comes first: the close, or the holder's finding that it cannot wait
// that way and giving the shell's number up. Here the close comes first, and the number is
// given up in the middle of it.
func TestCloseWhenTheExitCannotBeAwaited(t *testing.T) {
	for name, first := range map[string]bool{"the close begins first": true, "the number is given up first": false} {
		release := make(chan struct{})
		gaveUp := make(chan struct{})
		procs := hostProcs
		procs.await = func(int) error { <-release; return syscall.ENOSYS }
		root := ""
		h, _ := serveHere(t, func(cfg *Config) {
			root = filepath.Dir(filepath.Dir(cfg.Socket))
			cfg.User.Shell, _ = pidShell(t, root)
			cfg.procs = &procs
			cfg.Logf = func(format string, _ ...any) {
				if strings.Contains(format, "without collecting it") {
					close(gaveUp)
				}
			}
		})
		id := termID()
		h.create(id)
		pids := filepath.Join(root, "pids")
		waitFor(t, "the shell to start", func() bool { return len(pidsIn(pids)) == 1 })
		shell := pidsIn(pids)[0]
		if !first {
			close(release)
			<-gaveUp
			// Either order must end the shell; this only makes the second one likely here.
			time.Sleep(100 * time.Millisecond)
		}
		if err := h.c.Close(ctx(t), id); err != nil {
			t.Fatal(err)
		}
		if first {
			close(release)
		}
		deadline := time.Now().Add(3 * killGrace)
		for running(shell) && time.Now().Before(deadline) {
			time.Sleep(20 * time.Millisecond)
		}
		if running(shell) {
			t.Errorf("%s: a shell that ignores the hangup outlived the close of its terminal (pid %d)", name, shell)
			_ = syscall.Kill(shell, syscall.SIGKILL)
		}
	}
}

// Once a shell's number is given up, ending its terminal sends no signal by number at all:
// the shell alone is ended, by its handle.
func TestGivenUpNumberIsNotSignalled(t *testing.T) {
	cmd := exec.Command("/bin/sh", "-c", "trap '' HUP; echo ready; exec sleep 600")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	if _, err := out.Read(make([]byte, 8)); err != nil {
		t.Fatal(err)
	}
	null, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	var byNumber atomic.Int32
	tm := &term{pid: cmd.Process.Pid, cmd: cmd, pty: null, exited: make(chan struct{}), reaped: true}
	tm.srv = &Server{procs: procTable{
		list:   sessionProcs,
		signal: func(proc, int, ...syscall.Signal) bool { byNumber.Add(1); return true },
		group:  func(int, syscall.Signal) { byNumber.Add(1) },
	}}
	go func() { _ = cmd.Wait(); close(tm.exited) }()
	start := time.Now()
	select {
	case <-tm.kill():
	case <-time.After(5 * killGrace):
		t.Fatal("the terminal's end did not come")
	}
	select {
	case <-tm.exited:
	default:
		t.Errorf("after %v the shell that ignores the hangup still runs", time.Since(start))
		_ = cmd.Process.Kill()
	}
	if n := byNumber.Load(); n != 0 {
		t.Errorf("%d signals were sent by a number that had been given up", n)
	}
}

// A terminal closed while it is still being made is ended when it is there, and the create
// says it failed: nothing would end it later.
func TestCloseOfATerminalStillBeingMade(t *testing.T) {
	hold, making := make(chan struct{}), make(chan struct{})
	root := ""
	h, _ := serveHere(t, func(cfg *Config) {
		root = filepath.Dir(filepath.Dir(cfg.Socket))
		cfg.User.Shell, _ = pidShell(t, root)
		cfg.NewScreen = func(cols, rows uint16) (Screen, error) {
			close(making)
			<-hold
			return newStandIn(cols, rows), nil
		}
	})
	id := termID()
	made := make(chan error, 1)
	go func() {
		c, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _, err := h.c.Create(c, id, "", 80, 24)
		made <- err
	}()
	<-making
	if err := h.c.Close(ctx(t), id); err != nil {
		t.Fatal(err)
	}
	close(hold)
	if err := <-made; CodeOf(err) != CodeRefused {
		t.Errorf("the create of a terminal closed meanwhile: %v", err)
	}
	if _, terms, err := h.c.List(ctx(t)); err != nil || len(terms) != 0 {
		t.Errorf("after the close: %+v, %v", terms, err)
	}
	for _, pid := range pidsIn(filepath.Join(root, "pids")) {
		if running(pid) {
			t.Errorf("the shell of a terminal closed while it was made still runs (pid %d)", pid)
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	}
}

// A terminal that is done being made only once the holder is stopping is ended too, and the
// holder does not return before it has: no shell is left behind a holder that is gone.
func TestCreateThatEndsInAStoppingHolder(t *testing.T) {
	hold, making := make(chan struct{}), make(chan struct{})
	root := ""
	// The shell is hung up only once it has started and said so: one hung up as it starts is
	// gone at once, and the holder would have nothing to wait for.
	procs := hostProcs
	procs.list = func(sid int) ([]proc, bool) {
		for end := time.Now().Add(20 * time.Second); len(pidsIn(filepath.Join(root, "pids"))) == 0 && time.Now().Before(end); {
			time.Sleep(5 * time.Millisecond)
		}
		return sessionProcs(sid)
	}
	h, stop := serveHere(t, func(cfg *Config) {
		root = filepath.Dir(filepath.Dir(cfg.Socket))
		cfg.User.Shell, _ = pidShell(t, root)
		cfg.procs = &procs
		cfg.NewScreen = func(cols, rows uint16) (Screen, error) {
			close(making)
			<-hold
			return newStandIn(cols, rows), nil
		}
	})
	made := make(chan error, 1)
	go func() {
		c, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _, err := h.c.Create(c, termID(), "", 80, 24)
		made <- err
	}()
	<-making
	stopped := make(chan struct{})
	go func() { stop(); close(stopped) }()
	// Long enough, as a rule, for the holder to have begun stopping. When it has not, the
	// terminal is made first and ended with the others: the shell is gone either way, and
	// only the create's answer differs.
	time.Sleep(300 * time.Millisecond)
	close(hold)
	<-stopped
	// Its shell is gone by now, not later.
	pids := filepath.Join(root, "pids")
	for end := time.Now().Add(time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		for _, pid := range pidsIn(pids) {
			if running(pid) {
				t.Errorf("the holder stopped and left the shell of a terminal it was making (pid %d)", pid)
				_ = syscall.Kill(pid, syscall.SIGKILL)
				return
			}
		}
	}
	if len(pidsIn(pids)) != 1 {
		t.Errorf("the shell did not come as far as starting: the test shows nothing (%v)", pidsIn(pids))
	}
	<-made
}

// A screen that cannot go on is closed before the holder lets go of it: what it holds outside
// the holder's own memory is given back.
func TestFailedScreenIsClosed(t *testing.T) {
	var closed atomic.Int32
	h, _ := serveHere(t, func(cfg *Config) {
		cfg.NewScreen = func(cols, rows uint16) (Screen, error) {
			return &hooked{standIn: newStandIn(cols, rows), closed: &closed}, nil
		}
	})
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	if err := ty.Input([]byte("echo END$((1))SCREEN\n")); err != nil {
		t.Fatal(err)
	}
	<-f.done
	soon(t, "the terminal to be lost", func() bool { _, ti, err := h.c.Status(ctx(t), id); return err == nil && ti.Lost })
	// Closed after the terminal is said to be lost, not before: closing can wait for another
	// terminal's work, and a status does not wait for that.
	soon(t, "the failed screen to be closed", func() bool { return closed.Load() > 0 })
	// The shell's end closes the screen of a terminal that still has one. This one's is gone
	// by then, and is not closed again.
	soon(t, "the shell's end", func() bool { ti := h.status(id); return ti.ExitCode != nil || ti.Signal != "" })
	for end := time.Now().Add(200 * time.Millisecond); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if n := closed.Load(); n != 1 {
			t.Fatalf("the failed screen was closed %d times", n)
		}
	}
}

// When the program's terminal refuses a size the screen has taken, and the screen will not
// take the old one back, the screen's size is the one everyone is told: no subscriber is left
// with a size its snapshots do not have.
func TestResizeNeitherSideTakesBack(t *testing.T) {
	h, _ := serveHere(t, func(cfg *Config) {
		cfg.setsize = func(*os.File, *unix.Winsize) error { return syscall.EIO }
		cfg.NewScreen = func(cols, rows uint16) (Screen, error) {
			n := 0
			return &hooked{standIn: newStandIn(cols, rows), resize: func(uint16, uint16) error {
				if n++; n > 1 {
					return syscall.ENOMEM
				}
				return nil
			}}, nil
		}
	})
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	v := h.viewer(id)
	if err := ty.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	soon(t, "the typist and the viewer are told the screen's size", func() bool {
		c, r := f.size()
		vc, vr := v.size()
		return c == 100 && r == 30 && vc == 100 && vr == 30
	})
	if ti := h.status(id); ti.Cols != 100 || ti.Rows != 30 {
		t.Errorf("the terminal is said to be %dx%d, its screen is 100x30", ti.Cols, ti.Rows)
	}
}
