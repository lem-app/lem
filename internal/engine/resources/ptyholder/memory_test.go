// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime/debug"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
)

// A holder tells the collector where to keep its memory: at what its own
// limits let wait, and a fixed allowance. Without that the process holds
// twice what is live in the collector's memory before anything is given
// back. A lower limit set by whoever runs the holder is left as it is.
func TestHolderLimitsTheCollectorsMemory(t *testing.T) {
	was := debug.SetMemoryLimit(-1)
	t.Cleanup(func() { debug.SetMemoryLimit(was) })
	// A socket no holder can serve at: the holder starts and ends at once.
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	start := func() {
		t.Helper()
		code := mainWith([]string{filepath.Join(file, "holder.sock")}, io.Discard, nil,
			func(context.Context) (hostuser.Account, string, error) {
				return hostuser.Account{UID: uint32(os.Getuid()), Home: t.TempDir(), Shell: "/bin/sh"}, "", nil
			},
			func(cfg *Config) { cfg.Limits.MachineQueue, cfg.Limits.Snapshots = 8<<20, 4<<20 })
		if code != 1 {
			t.Fatalf("a holder with no place for its socket ended with %d", code)
		}
	}
	// Whatever limit the test itself was started with.
	debug.SetMemoryLimit(math.MaxInt64)
	start()
	if got, want := debug.SetMemoryLimit(-1), int64(8<<20+2*4<<20+2*1<<20+heapAllowance); got != want {
		t.Errorf("the collector's limit in a holder is %d, not the %d its limits come to", got, want)
	}
	debug.SetMemoryLimit(64 << 20)
	start()
	if got := debug.SetMemoryLimit(-1); got != 64<<20 {
		t.Errorf("a limit of %d set for the holder was replaced by %d", 64<<20, got)
	}
	if got, want := heapLimit(Limits{}), int64(128<<20+2*128<<20+2*32<<20+heapAllowance); got != want {
		t.Errorf("with the limits as they come the collector's limit is %d, not %d", got, want)
	}
}
