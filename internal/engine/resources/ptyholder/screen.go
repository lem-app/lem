// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import "errors"

// Screen is all the holder asks of a terminal emulator. One belongs to one terminal and is
// called by one goroutine at a time.
type Screen interface {
	// Write takes the program's output, in order, and returns what of it is handed on to
	// subscribers, valid until the next Write. That is not all of it: a program's own
	// clipboard strings are taken out, because a browser cannot tell them from a copy the
	// machine allowed. Only out ever reaches a subscriber.
	//
	// ground is an offset in all the bytes ever handed on: the last point at which the parser
	// stood between sequences and characters. The bytes after it belong to something not yet
	// complete; at rest it may be one character short of the end, while the next one could
	// still join the last.
	//
	// A sequence that has not ended is kept, with ground at its start, up to a length of the
	// screen's own choosing; a longer one the screen takes nothing of, and ground stays at
	// its start until it has ended. After a restart (see Fault) ground is at or past the
	// place the screen was begun again at, never before it.
	Write(p []byte) (out []byte, ground uint64)
	// Snapshot is VT text that redraws the terminal as it stood at that offset: the primary
	// screen with its scrollback, the alternate screen when it is active, the modes, the cursor
	// and the title. A reader that takes it, and then the bytes handed on after the offset,
	// sees what a reader of all of them sees. It is one text, with no places marked where it
	// may be divided.
	Snapshot() []byte
	// Resize changes the size, or refuses a size the screen has no memory for and stays as
	// it was.
	Resize(cols, rows uint16) error
	// Effects returns what the output asked for since the last call, and forgets it.
	Effects() Effects
	// Fault is nil while nothing has failed. A fault that wraps ErrScreenEnded is the end:
	// the screen hands on nothing more. Any other is a restart: the screen goes on, begun
	// again empty, with every byte still handed on, and what subscribers were sent before no
	// longer adds up to what it holds. Each failure is reported by a new value.
	Fault() error
	// Memory is what the screen and its scrollback hold, in bytes.
	Memory() uint64
	Close()
}

// Effects is what a program's output asked of the terminal beyond drawing.
type Effects struct {
	// Answers to the program's queries, to be written to it as if typed.
	Reply []byte
	// Each text the program asked to put on the clipboard. A request to read the clipboard is
	// never an effect.
	Clipboard [][]byte
	// Set when the title changed; it may point at an empty string.
	Title *string
	// Set when the state the program reports of itself changed: a word such as idle, working,
	// blocked, done or error, or empty when the program took its report back.
	Status *string
}

// ErrScreenEnded is in the Fault of a screen that cannot go on. Its terminal is lost.
var ErrScreenEnded = errors.New("holder: the terminal's screen cannot go on")

// NewScreen makes the emulator of a new terminal. The emulator bounds its own memory.
type NewScreen func(cols, rows uint16) (Screen, error)
