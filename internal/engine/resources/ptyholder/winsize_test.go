// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"errors"
	"syscall"
	"testing"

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
