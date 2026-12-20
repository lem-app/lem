// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"testing"
	"time"
)

// A Fault is one control of a terminal attachment, taken away so that a test can watch what
// the control was for happen.
type Fault int

const (
	// A view attachment is given a subscription that can type and size.
	FaultViewCanType Fault = iota + 1
	// A program's copy goes to whoever's subscription it came on, at any time.
	FaultCopiesToAnyone
)

// PlantFault is for tests of the stream path that live outside this package, and for nothing
// else: it panics in a binary that is not a test's, before it has touched anything. What it
// takes away is taken from this manager alone.
func (m *Manager) PlantFault(f Fault) {
	if !testing.Testing() {
		panic("resources: PlantFault outside a test")
	}
	switch f {
	case FaultViewCanType:
		m.hooks.viewAsTypist = true
	case FaultCopiesToAnyone:
		m.hooks.noCopyPolicy = true
	}
}

// SetSnapshotStall shortens how long an attachment may take none of its snapshot, for tests of
// the stream path that live outside this package; like PlantFault, it panics outside a test.
func (m *Manager) SetSnapshotStall(d time.Duration) {
	if !testing.Testing() {
		panic("resources: SetSnapshotStall outside a test")
	}
	m.hooks.snapshotStall = d
}
