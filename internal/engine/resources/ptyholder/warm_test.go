// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// The first terminal of a holder that has been up for a moment does not wait for the emulator to
// be compiled: that is under way from the start. Judged against a holder just started, whose
// first terminal does wait.
func TestTheFirstTerminalFindsTheEmulatorCompiled(t *testing.T) {
	first := func(up time.Duration) time.Duration {
		emulator, done := Emulator(screen.Limits{})
		defer done()
		time.Sleep(up)
		began := time.Now()
		s, err := emulator(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		took := time.Since(began)
		s.Close()
		return took
	}
	cold := first(0)
	warm := first(3*cold + time.Second)
	t.Logf("first terminal after %v just started, %v a moment later", cold, warm)
	if warm > cold/2 {
		t.Errorf("the first terminal took %v, and %v of a holder just started: the emulator was not compiled ahead", warm, cold)
	}
}
