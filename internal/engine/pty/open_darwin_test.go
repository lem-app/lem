// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package pty

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func init() { notEnded = grantsNotEnded.Load }

// What one process of TestDarwinManyOpensAtOnce saw, as it prints it.
const openedFormat = "opened %d, ENXIO %d, grants not ended %d, most tries for one %d\n"

// Programs that know nothing of each other open and close terminals all at once, as several
// on a Mac do. Every open has its terminal, and the log says what it met on the way. A run may
// meet neither fault: the kernel's table only ever grows, so it is full as one is closed only
// in the first run after a start that needs so many, and a terminal seldom misses its name.
// TestDarwinPtmxErrors and TestDarwinGrantThatNeverEnds plant them.
func TestDarwinManyOpensAtOnce(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			cmd := exec.Command(self, "-test.run=^TestDarwinOpener$", "-test.v")
			cmd.Env = append(os.Environ(), "LEM_PTY_OPENER=1")
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Errorf("%v: %s", err, out)
				return
			}
			_, said, _ := strings.Cut(string(out), "opened ")
			var opened, refused, stuck, most int
			if _, err := fmt.Sscanf("opened "+said, openedFormat, &opened, &refused, &stuck, &most); err != nil || opened == 0 {
				t.Errorf("a program opened nothing (%v): %s", err, out)
			}
			t.Logf(strings.TrimSpace(openedFormat), opened, refused, stuck, most)
		})
	}
	wg.Wait()
}

// A program of TestDarwinManyOpensAtOnce.
func TestDarwinOpener(t *testing.T) {
	if os.Getenv("LEM_PTY_OPENER") != "1" {
		t.Skip("run by TestDarwinManyOpensAtOnce")
	}
	var mu sync.Mutex
	var opened, refused, most int
	var wg sync.WaitGroup
	end := time.Now().Add(3 * time.Second)
	for i := range 4 {
		wg.Go(func() {
			// At most 34 here and 136 in the four programs, of the 511 a Mac allows.
			var held []int
			release := func() {
				for _, fd := range held {
					_ = unix.Close(fd)
				}
				held = held[:0]
			}
			defer release()
			for time.Now().Before(end) {
				tries, no := 0, 0
				m, s, err := openPair(func() (int, error) {
					tries++
					fd, err := openPtmx()
					if err == unix.ENXIO {
						no++
					}
					return fd, err
				}, askGrant)
				mu.Lock()
				opened, refused, most = opened+1, refused+no, max(most, tries)
				mu.Unlock()
				if err != nil {
					t.Errorf("after %d tries: %v", tries, err)
					return
				}
				held = append(held, m)
				_ = unix.Close(s)
				if len(held) >= 7+i {
					release()
				}
			}
		})
	}
	wg.Wait()
	fmt.Printf("\n"+openedFormat, opened, refused, grantsNotEnded.Load(), most)
}

func TestDarwinPtmxErrors(t *testing.T) {
	for _, c := range []struct {
		name         string
		fails, tries int
		errno, want  error
	}{
		{"refused until the last try", masterTries - 1, masterTries, unix.ENXIO, nil},
		{"no terminal left", masterTries + 1, masterTries, unix.ENXIO, unix.ENOSPC},
		{"another error", 2, 1, unix.EMFILE, unix.EMFILE},
	} {
		tries := 0
		_, err := openMaster(func() (int, error) {
			if tries++; tries <= c.fails {
				return -1, c.errno
			}
			return 0, nil
		})
		if tries != c.tries || !errors.Is(err, c.want) {
			t.Errorf("%s: %v after %d tries; want %v after %d", c.name, err, tries, c.want, c.tries)
		}
	}
}

// The planted fault: a grant that is asked again for as long as the descriptor is there, as the
// kernel does for a terminal without a name. The control: the open ends, with a terminal when
// a later one has its name and with an error when none has, and leaves no descriptor.
func TestDarwinGrantThatNeverEnds(t *testing.T) {
	for _, nameless := range []int{1, grantTries} {
		before := grantsNotEnded.Load()
		var masters []int
		m, s, err := openPair(func() (int, error) {
			fd, err := openPtmx()
			masters = append(masters, fd)
			return fd, err
		}, func(m int) error {
			for len(masters) <= nameless {
				if _, err := unix.FcntlInt(uintptr(m), unix.F_GETFD, 0); err != nil {
					return err
				}
			}
			return askGrant(m)
		})
		if nameless < grantTries {
			if err != nil || len(masters) != nameless+1 {
				t.Fatalf("%d without a name: %v after %d terminals", nameless, err, len(masters))
			}
			_ = unix.Close(s)
			_ = unix.Close(m)
		} else if !errors.Is(err, errGrant) || len(masters) != grantTries {
			t.Errorf("none with a name: %v after %d terminals", err, len(masters))
		}
		if n := grantsNotEnded.Load() - before; n != int64(nameless) {
			t.Errorf("%d grants counted that did not end, of %d", n, nameless)
		}
		for _, fd := range masters {
			if _, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0); err == nil {
				t.Errorf("descriptor %d is left open", fd)
			}
		}
	}
}

// Takes every terminal the machine has for a moment, so only where the machine is the test's.
func TestDarwinNoTerminalLeft(t *testing.T) {
	if os.Getenv("LEM_TEST_REQUIRE_LIVE") != "1" {
		t.Skip("takes every terminal of the machine; LEM_TEST_REQUIRE_LIVE=1 runs it")
	}
	most, err := unix.SysctlUint32("kern.tty.ptmx_max")
	if err != nil {
		t.Fatal(err)
	}
	var held []int
	release := func() {
		for _, fd := range held {
			_ = unix.Close(fd)
		}
		held = nil
	}
	defer release()
	for {
		began := time.Now()
		m, err := openMaster(openPtmx)
		if err != nil {
			took := time.Since(began)
			t.Logf("%d terminals of %d, then in %v: %v", len(held), most, took, err)
			if !errors.Is(err, unix.ENOSPC) || took > time.Second {
				t.Error("a Mac with no terminal left does not say so at once")
			}
			break
		}
		if held = append(held, m); len(held) > int(most) {
			t.Fatalf("%d terminals, of %d allowed", len(held), most)
		}
	}
	release()
	m, s, err := Open()
	if err != nil {
		t.Fatalf("with room again: %v", err)
	}
	_ = m.Close()
	_ = s.Close()
}
