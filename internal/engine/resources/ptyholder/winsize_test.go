// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"errors"
	"os"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/creack/pty"
)

// A terminal can end while it is being resized. Each round closes one's file against a resize
// of it, under the race detector: the resize holds the file or is told that it is closed, and
// never uses a number that may be another terminal's by then.
func TestResizeAgainstTheTerminalsEnd(t *testing.T) {
	for range 200 {
		master, slave, err := pty.Open()
		if err != nil {
			t.Fatal(err)
		}
		closed := make(chan struct{})
		go func() { defer close(closed); _ = master.Close() }()
		if err := setWinsize(master, &pty.Winsize{Rows: 30, Cols: 100}); err != nil {
			// Closed is an answer; the kernel's refusal of a number is not.
			var no syscall.Errno
			if errors.As(err, &no) {
				t.Errorf("the resize reached a file that was closed: %v", err)
			}
		}
		<-closed
		_ = slave.Close()
	}
}

func TestSetWinsize(t *testing.T) {
	master, slave, err := pty.Open()
	if err != nil {
		t.Fatal(err)
	}
	defer master.Close()
	defer slave.Close()
	if err := setWinsize(master, &pty.Winsize{Rows: 31, Cols: 101}); err != nil {
		t.Fatal(err)
	}
	rows, cols, err := pty.Getsize(slave)
	if err != nil || rows != 31 || cols != 101 {
		t.Fatalf("the program sees %dx%d, %v; want 101x31", cols, rows, err)
	}
}

// The planted fault: as a size is set, the one before is written back, as readline does when it
// asked for the size just before and sets it just after. The control: the program is given the
// size that was asked for all the same; and a size a program sets of itself is left alone.
func TestASizeTheShellPutBackIsSetAgain(t *testing.T) {
	var undone atomic.Bool
	h, _ := serveHere(t, func(cfg *Config) {
		cfg.setsize = func(f *os.File, ws *pty.Winsize) error {
			before, err := getWinsize(f)
			if err != nil {
				return err
			}
			if err := setWinsize(f, ws); err != nil {
				return err
			}
			if undone.CompareAndSwap(false, true) {
				return setWinsize(f, &pty.Winsize{Rows: before.Row, Cols: before.Col})
			}
			return nil
		}
	})
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	if err := ty.Resize(132, 50); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the size to be undone", undone.Load)
	time.Sleep(resizeChecks[len(resizeChecks)-1] + 200*time.Millisecond)
	if err := ty.Input([]byte("echo size-$(stty size | tr ' ' x)\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the shell's word on its size", func() bool { return f.saw("size-50x132") || f.saw("size-24x80") })
	if !f.saw("size-50x132") {
		t.Fatal("the shell kept the size that was put back")
	}
	if err := ty.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the next size", func() bool { return h.status(id).Cols == 100 })
	if err := ty.Input([]byte("stty cols 77; sleep 1.5; echo own-$(stty size | tr ' ' x)\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the program's own size", func() bool { return f.saw("own-30x77") || f.saw("own-30x100") })
	if !f.saw("own-30x77") {
		t.Error("a size the program chose was taken from it")
	}
}
