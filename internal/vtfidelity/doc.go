// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package vtfidelity holds tests only: no binary links it.
//
// It asks one question of the engine's terminal emulator
// (internal/engine/resources/screen, libghostty-vt run as its official wasm
// build in pure Go): when a terminal's screen and scrollback are kept in it
// and handed to the browser as VT text, does the frame's xterm.js draw what
// it would have drawn from the program's own bytes?
//
// testdata/corpus holds recorded terminal sessions (corpus.json names them
// and gives each one's checksum; the test pins corpus.json's). TestFidelity
// feeds each to the emulator and, wherever the session was idle, takes the
// snapshot and replays it into xterm.js as the frame configures it, on a
// terminal that was used before and reset as the frame resets its own. That
// terminal is compared, cell by cell and state by state, with a second
// xterm.js fed what the emulator handed on of the recording: once right
// away, and once more after both have been fed the rest, as a browser that
// attached there would be. Every difference it allows is an entry of
// exceptions, pinned to what it is; anything else fails.
//
// TestAttachAnywhere does the same at places where no session was idle: in
// the middle of output, of an escape sequence, of a character.
//
// TestBench (scripts/vt-bench.sh) measures what keeping the state costs.
// TestRecord (scripts/vt-corpus.sh record) records the corpus again.
package vtfidelity
