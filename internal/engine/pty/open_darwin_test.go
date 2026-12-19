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

// What one process of TestDarwinManyOpensAtOnce saw, as it prints it.
const openedFormat = "opened %d, ENXIO %d, most tries for one %d\n"

// Programs that know nothing of each other open and close terminals all at once, as several
// on a Mac do, and hold more and then fewer of them, so that the kernel's table is full again
// and again as one is closed. Every open has its terminal; the log says how many tries it took.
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
			var opened, refused, most int
			if _, err := fmt.Sscanf("opened "+said, openedFormat, &opened, &refused, &most); err != nil || opened == 0 {
				t.Errorf("a program opened nothing (%v): %s", err, out)
			}
			t.Logf(strings.TrimSpace(openedFormat), opened, refused, most)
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
				m, err := openMaster(func() (int, error) {
					tries++
					fd, err := openPtmx()
					if err == unix.ENXIO {
						no++
					}
					return fd, err
				})
				mu.Lock()
				opened, refused, most = opened+1, refused+no, max(most, tries)
				mu.Unlock()
				if err != nil {
					t.Errorf("after %d tries: %v", tries, err)
					return
				}
				held = append(held, m)
				s, err := openSlave(m)
				if err != nil {
					t.Error(err)
					return
				}
				_ = unix.Close(s)
				if len(held) >= 7+i {
					release()
				}
			}
		})
	}
	wg.Wait()
	fmt.Printf("\n"+openedFormat, opened, refused, most)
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
