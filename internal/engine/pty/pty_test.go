// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package pty

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// As the program of TestNoOtherProgramHasATerminal: fails when it has a terminal beyond its
// standard input, output and error, or one of these does not block.
func TestMain(m *testing.M) {
	if os.Getenv("LEM_PTY_CHILD") == "1" {
		for fd := range 3 {
			if mode, err := unix.FcntlInt(uintptr(fd), unix.F_GETFL, 0); err != nil || mode&unix.O_NONBLOCK != 0 {
				os.Exit(4)
			}
		}
		for fd := 3; fd < 256; fd++ {
			if _, err := unix.IoctlGetWinsize(fd, unix.TIOCGWINSZ); err == nil {
				os.Exit(3)
			}
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// How many grants the kernel did not end, where it has them: on macOS.
var notEnded = func() int64 { return 0 }

// deep makes the goroutine's stack grow, so that the next collection has one to shrink.
//
//go:noinline
func deep(n int) byte {
	var pad [1 << 10]byte
	if n > 0 {
		pad[n] = deep(n - 1)
	}
	return pad[n/2]
}

// A terminal's two ends are each other's whatever the collector does meanwhile. A collection
// may move a goroutine's stack; an address on it that the kernel is given as a plain number is
// then nobody's, and what the kernel writes there, a terminal's number or name, is lost. Read
// as 0, the number is another terminal's.
func TestTheTwoEndsAreOnePairWhileStacksMove(t *testing.T) {
	var stop atomic.Bool
	var wg sync.WaitGroup
	wg.Go(func() {
		for !stop.Load() {
			runtime.GC()
		}
	})
	defer func() { stop.Store(true); wg.Wait() }()
	// The first number is taken, so that nothing else is rightly given it.
	first, slave, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	defer slave.Close()
	before := notEnded()
	var opened atomic.Uint32
	var openers sync.WaitGroup
	end := time.Now().Add(time.Second)
	for range 8 {
		openers.Go(func() {
			for time.Now().Before(end) && !t.Failed() {
				deep(40)
				m, s, err := Open()
				if err != nil {
					t.Errorf("after %d pairs: %v", opened.Load(), err)
					return
				}
				// A size no other pair has, set at one end, is the other's.
				n := opened.Add(1)
				want := unix.Winsize{Col: uint16(n), Row: uint16(n >> 16), Xpixel: 1}
				if err := unix.IoctlSetWinsize(int(m.Fd()), unix.TIOCSWINSZ, &want); err != nil {
					t.Errorf("pair %d: %v", n, err)
				}
				if got, err := unix.IoctlGetWinsize(int(s.Fd()), unix.TIOCGWINSZ); err != nil || *got != want {
					t.Errorf("pair %d: the program's end has the size %v, not %v (%v)", n, got, want, err)
				}
				_ = m.Close()
				_ = s.Close()
			}
		})
	}
	openers.Wait()
	if opened.Load() == 0 {
		t.Error("no pair was opened")
	}
	t.Logf("%d pairs, grants not ended %d", opened.Load(), notEnded()-before)
}

// The program asks /dev/tty, which is its controlling terminal or nothing.
func TestStart(t *testing.T) {
	cmd := exec.Command("sh", "-c", "stty size </dev/tty")
	m, err := Start(cmd, 101, 31)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	// Linux ends the output of a terminal nobody has open with EIO, macOS with the end of file.
	out, err := io.ReadAll(m)
	if err != nil && !errors.Is(err, unix.EIO) {
		t.Error(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Error(err)
	}
	if got := strings.TrimSpace(string(out)); got != "31 101" {
		t.Errorf("the program's controlling terminal: %q, not 31 rows and 101 columns", got)
	}
}

func TestNoOtherProgramHasATerminal(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	var stop atomic.Bool
	var openers, starters sync.WaitGroup
	for range 4 {
		openers.Go(func() {
			for !stop.Load() {
				m, s, err := Open()
				if err != nil {
					t.Error(err)
					return
				}
				_ = m.Close()
				_ = s.Close()
			}
		})
	}
	for i := range 8 {
		starters.Go(func() {
			for range 25 {
				cmd := exec.Command(self)
				// Under the race detector a program waits a second before it exits, unless told not to.
				cmd.Env = append(os.Environ(), "LEM_PTY_CHILD=1", "GORACE=atexit_sleep_ms=0")
				if i%2 == 0 {
					m, err := Start(cmd, 80, 24)
					if err != nil {
						t.Error(err)
						return
					}
					defer m.Close()
				} else if err := cmd.Start(); err != nil {
					t.Error(err)
					return
				}
				if err := cmd.Wait(); err != nil {
					t.Errorf("a program has a terminal that is not its own (3) or does not block (4): %v", err)
				}
			}
		})
	}
	starters.Wait()
	stop.Store(true)
	openers.Wait()
}

// The program's end stays open, as a job that outlives its shell keeps it.
func TestCloseEndsWhatIsInFlight(t *testing.T) {
	for name, op := range map[string]func(*os.File) (int, error){
		"read": func(m *os.File) (int, error) { return m.Read(make([]byte, 1)) },
		// Lines that no program reads, until the terminal takes no more.
		"write": func(m *os.File) (int, error) { return m.Write([]byte("line\n")) },
	} {
		t.Run(name, func(t *testing.T) {
			m, s, err := Open()
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			var did atomic.Int64
			ended := make(chan error, 1)
			go func() {
				for {
					if _, err := op(m); err != nil {
						ended <- err
						return
					}
					did.Add(1)
				}
			}()
			for before := int64(-1); before != did.Load(); time.Sleep(100 * time.Millisecond) {
				before = did.Load()
			}
			select {
			case err := <-ended:
				t.Fatalf("ended before the close: %v", err)
			default:
			}
			if err := m.Close(); err != nil {
				t.Error(err)
			}
			select {
			case err := <-ended:
				if !errors.Is(err, os.ErrClosed) {
					t.Error(err)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("still in flight after the close")
			}
		})
	}
}

// With room for no descriptor, for one, and so on until a program starts: each refusal names
// its cause and leaves the room there was.
func TestAFailedStartLeavesNoDescriptor(t *testing.T) {
	start := func() error {
		cmd := exec.Command("true")
		m, err := Start(cmd, 80, 24)
		if err != nil {
			return err
		}
		defer m.Close()
		return cmd.Wait()
	}
	// What the runtime opens once, it opens here.
	if err := start(); err != nil {
		t.Fatal(err)
	}
	var old unix.Rlimit
	if err := unix.Getrlimit(unix.RLIMIT_NOFILE, &old); err != nil {
		t.Fatal(err)
	}
	const most = 64
	low := old
	low.Cur = most
	if err := unix.Setrlimit(unix.RLIMIT_NOFILE, &low); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = unix.Setrlimit(unix.RLIMIT_NOFILE, &old) }()
	var fill []int
	defer func() {
		for _, fd := range fill {
			_ = unix.Close(fd)
		}
	}()
	for {
		fd, err := unix.Open("/dev/null", unix.O_RDONLY|unix.O_CLOEXEC, 0)
		if err != nil {
			break
		}
		fill = append(fill, fd)
	}
	room := func() (n int) {
		for fd := range most {
			if _, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0); err != nil {
				n++
			}
		}
		return n
	}
	for want := 0; ; want++ {
		err := start()
		if got := room(); got != want {
			t.Fatalf("room for %d descriptors, %d before the start (%v)", got, want, err)
		}
		if err == nil {
			if want < 2 {
				t.Errorf("started with room for %d descriptors", want)
			}
			return
		}
		if !errors.Is(err, unix.EMFILE) {
			t.Fatalf("with room for %d descriptors: %v", want, err)
		}
		if len(fill) == 0 {
			t.Fatal("no room was enough")
		}
		_ = unix.Close(fill[0])
		fill = fill[1:]
	}
}
