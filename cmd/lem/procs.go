// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"os"
	"runtime"
)

// The most threads the engine and the holder run Go code on at once, each of them.
//
// The Go runtime starts with as many as the machine has CPUs, or as its control group's CPU
// limit allows. Both commands spend their lives waiting and then doing a little: a key, a line
// of output, a frame. Where one process does all of that for a terminal and its browser, each
// wake on a machine of a hundred and more CPUs sets idle threads looking for work that is not
// there, and the same output was measured to cost three times the processor time it does on
// four.
//
// The trade is on a busy machine: each terminal that prints keeps one thread busy in its
// screen, so with more terminals printing at once than the bound they share it. Measured with
// 32 terminals printing at once on 128 CPUs (scripts/holder-bench.sh path), 32 is the
// smallest bound within a few percent of the best: at 16 they moved a tenth less, and a key
// typed beside them took 26 ms to its echo where it takes one. A single terminal's flood
// would cost the holder less at 16 or below, and that is what is given up for the many. Past
// 32 terminals all printing at once, they wait for one another where an unbounded runtime
// would have run them side by side.
const procsMax = 32

// procs is runtime.GOMAXPROCS, or a test's stand-in for it.
var procs = runtime.GOMAXPROCS

// boundProcs keeps a command that stays running to procsMax. A GOMAXPROCS in the environment
// is the user's word and is left alone, above the bound or below. What the runtime chose by
// itself is only ever lowered: on a smaller machine, or under a CPU limit below the bound,
// nothing is set, and the runtime goes on following the limit when it changes. Once the bound
// is set the runtime no longer does: a limit lowered later to less than the bound is not
// followed until the command starts again.
func boundProcs() {
	if os.Getenv("GOMAXPROCS") != "" {
		return
	}
	if procs(0) > procsMax {
		procs(procsMax)
	}
}
