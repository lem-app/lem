// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

type warmedPool struct {
	*screen.Pool
	warmed chan struct{}
}

func (p warmedPool) Warm() { p.Pool.Warm(); close(p.warmed) }

func TestTheEmulatorIsCompiledBeforeTheFirstTerminal(t *testing.T) {
	p := warmedPool{screen.NewPool(screen.Limits{}), make(chan struct{})}
	_, done := emulatorOf(p)
	defer done()
	select {
	case <-p.warmed:
	case <-time.After(compileWait):
		t.Fatal("no terminal was asked for, and the emulator is not compiled")
	}
}
