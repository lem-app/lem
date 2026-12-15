// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package vtfidelity holds tests only: no binary links it.
//
// It asks one question of libghostty-vt, run as its official wasm build in
// pure Go: when a terminal's screen and scrollback are kept in it and handed
// to the browser as VT text, does the frame's xterm.js draw what it would
// have drawn from the program's own bytes?
//
// testdata/corpus holds recorded terminal sessions (corpus.json names them).
// TestFidelity feeds each to libghostty-vt, takes the snapshot, replays it
// into xterm.js as the frame configures it, feeds the recording itself to a
// second xterm.js, and compares the two cell by cell. Every difference it
// allows is a named, counted entry of exceptions; anything else fails.
//
// TestBench (scripts/vt-bench.sh) measures what keeping the state costs.
// TestRecord (scripts/vt-corpus.sh record) records the corpus again.
package vtfidelity
