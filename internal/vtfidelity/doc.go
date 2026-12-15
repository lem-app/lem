// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package vtfidelity holds tests only: no binary links it.
//
// It asks one question of libghostty-vt, run as its official wasm build in
// pure Go: when a terminal's screen and scrollback are kept in it and handed
// to the browser as VT text, does the frame's xterm.js draw what it would
// have drawn from the program's own bytes?
//
// testdata/corpus holds recorded terminal sessions (corpus.json names them
// and gives each one's checksum; the test pins corpus.json's). TestFidelity
// feeds each to libghostty-vt and, wherever the session was idle, takes the
// snapshot and replays it into xterm.js as the frame configures it. That
// terminal is compared, cell by cell and state by state, with a second
// xterm.js fed the recording itself: once right away, and once more after
// both have been fed the rest of the recording, as a browser that attached
// there would be. Every difference it allows is an entry of exceptions,
// pinned to what it is; anything else fails.
//
// TestBench (scripts/vt-bench.sh) measures what keeping the state costs.
// TestRecord (scripts/vt-corpus.sh record) records the corpus again.
package vtfidelity
