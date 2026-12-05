// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package attach

import (
	"io"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
)

// S-06 layer 1 alone: a view stream over a plain shell (no tmux, no host
// filter) types nothing and scrolls nothing; the same input through a
// control stream runs.
func TestS06ViewStreamDropsInput(t *testing.T) {
	dir := t.TempDir()
	for _, view := range []bool{false, true} {
		var n atomic.Int32
		cmd := provider.AttachCommand{Argv: []string{"/bin/sh"}, Env: []string{"PATH=" + os.Getenv("PATH"), "TERM=xterm-256color"}}
		open := Open
		if view {
			open = OpenView
		}
		s, err := open(cmd, 80, 24, slot(&n))
		if err != nil {
			t.Fatal(err)
		}
		go func() { _, _ = io.Copy(io.Discard, s) }()
		var scrolls atomic.Int32
		s.SetScroll(func(int) { scrolls.Add(1) })
		mark := filepath.Join(dir, "typed")
		if k, err := s.Write([]byte("touch " + mark + "\r")); err != nil || k == 0 {
			t.Fatalf("view %v: write %d %v", view, k, err)
		}
		s.Scroll(-3)
		s.Resize(20, 5)
		if view {
			time.Sleep(time.Second)
			if _, err := os.Stat(mark); err == nil {
				t.Error("SECURE: a view stream's input ran")
			}
			if scrolls.Load() != 0 {
				t.Error("SECURE: a view stream scrolled")
			}
		} else {
			deadline := time.Now().Add(3 * time.Second)
			for _, err := os.Stat(mark); err != nil && time.Now().Before(deadline); _, err = os.Stat(mark) {
				time.Sleep(20 * time.Millisecond)
			}
			if _, err := os.Stat(mark); err != nil || scrolls.Load() != 1 {
				t.Fatalf("control stream: %v, %d scrolls", err, scrolls.Load())
			}
		}
		_ = os.Remove(mark)
		_ = s.Close()
	}
}
