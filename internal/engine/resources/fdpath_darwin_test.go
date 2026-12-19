// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// growStack makes the goroutine's stack grow, so that the next collection has one to shrink.
//
//go:noinline
func growStack(n int) byte {
	var pad [1 << 10]byte
	if n > 0 {
		pad[n] = growStack(n - 1)
	}
	return pad[n/2]
}

// A collection may move the stack that the path is read into: the path is the file's all the
// same, and not the nothing that is left where the kernel did not write.
func TestDarwinPathOfAFileWhileStacksMove(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var stop atomic.Bool
	var collector, readers sync.WaitGroup
	collector.Go(func() {
		for !stop.Load() {
			runtime.GC()
		}
	})
	defer func() { stop.Store(true); collector.Wait() }()
	var read atomic.Int64
	end := time.Now().Add(time.Second)
	for i := range 8 {
		readers.Go(func() {
			want := filepath.Join(dir, strconv.Itoa(i))
			f, err := os.Create(want)
			if err != nil {
				t.Error(err)
				return
			}
			defer f.Close()
			for time.Now().Before(end) && !t.Failed() {
				growStack(40)
				if got, err := fdPath(int(f.Fd())); err != nil || got != want {
					t.Errorf("after %d paths: %q, %v; want %q", read.Load(), got, err, want)
				}
				read.Add(1)
			}
		})
	}
	readers.Wait()
	if read.Load() == 0 {
		t.Error("no path was read")
	}
	t.Logf("%d paths", read.Load())
}
