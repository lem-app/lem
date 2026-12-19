// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
)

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
// may move a goroutine's stack, and a pty library that gives the kernel an address on it as a
// plain number then reads a terminal's number as 0: the shell is started on /dev/pts/0,
// another terminal's, or is refused it, and the terminal "could not be created".
func TestTheTwoEndsAreOnePairWhileStacksMove(t *testing.T) {
	var stop atomic.Bool
	var wg sync.WaitGroup
	wg.Go(func() {
		for !stop.Load() {
			runtime.GC()
		}
	})
	defer func() { stop.Store(true); wg.Wait() }()
	// Number 0 is taken, so that nothing else is rightly given it.
	first, slave, err := pty.Open()
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	defer slave.Close()
	var opened atomic.Int64
	var openers sync.WaitGroup
	end := time.Now().Add(time.Second)
	for range 8 {
		openers.Go(func() {
			for time.Now().Before(end) && !t.Failed() {
				deep(40)
				m, s, err := pty.Open()
				if err != nil {
					t.Errorf("after %d pairs: %v", opened.Load(), err)
					return
				}
				n, err := unix.IoctlGetUint32(int(m.Fd()), unix.TIOCGPTN)
				if want := "/dev/pts/" + strconv.Itoa(int(n)); err != nil || s.Name() != want {
					t.Errorf("after %d pairs: the program's end is %s; the holder's end is that of %s (%v)", opened.Load(), s.Name(), want, err)
				}
				opened.Add(1)
				_ = m.Close()
				_ = s.Close()
			}
		})
	}
	openers.Wait()
	t.Logf("%d pairs", opened.Load())
}
