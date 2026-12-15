// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

// Screen is all the holder asks of a terminal emulator. One belongs to one terminal and is
// called by one goroutine at a time.
type Screen interface {
	// Write takes the program's output, in order. It returns the offset, counted over every
	// byte ever written, of the last point at which the parser stood between sequences and
	// characters: the bytes after it belong to something not yet complete.
	Write(p []byte) (ground uint64)
	// Snapshot is VT text that redraws the terminal as it stood at that offset: the primary
	// screen with its scrollback, the alternate screen when it is active, the modes, the cursor
	// and the title. A reader that takes it, and then the bytes written after the offset, sees
	// what a reader of the whole stream sees.
	Snapshot() []byte
	Resize(cols, rows uint16)
	// Effects returns what the output asked for since the last call, and forgets it.
	Effects() Effects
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
	// The last program-status record, when one arrived; empty when the program took it back.
	Status *string
}

// NewScreen makes the emulator of a new terminal. The emulator bounds its own memory.
type NewScreen func(cols, rows uint16) (Screen, error)
