// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import "github.com/lem-app/lem/internal/engine/resources/screen"

// Screen is all the holder asks of a terminal emulator; the emulator's own terminal
// (screen.Screen) is one as it is. One belongs to one terminal and is called by one goroutine
// at a time.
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
	// How far behind the end ground can be depends on what the program is in the middle of.
	// In text, and in the head of an escape or control sequence, it is bounded: the screen
	// makes a place in text that has gone on long without one, and ends a head that has grown
	// past any real one. In a string (a title, a link, a device control or application
	// string) it is not: ground stays at the string's start until the string has ended,
	// however long that takes. After a restart (see Fault) ground is at or past the place the
	// screen was begun again at, never before it.
	Write(p []byte) (out []byte, ground uint64)
	// Snapshot is VT text that redraws the terminal as it stood at that offset: the primary
	// screen with its scrollback, the alternate screen when it is active, the modes, the cursor
	// and the title. A reader that takes it, and then the bytes handed on after the offset,
	// sees what a reader of all of them sees. It is one text, with no places marked where it
	// may be divided. nil is no snapshot, not one of an empty terminal: the screen is closed,
	// has ended, or failed while it was describing itself. A screen that makes its snapshots
	// in turn with other terminals' is a turns as well, and is then asked through that.
	Snapshot() []byte
	// Resize changes the size, or refuses a size the screen has no memory for and stays as
	// it was. A screen that fails in the middle of it and begins again does not refuse: that
	// shows in Fault alone.
	Resize(cols, rows uint16) error
	// Effects returns what the output asked for since the last call, and forgets it.
	Effects() screen.Effects
	// Fault is nil while nothing has failed. A fault that wraps screen.ErrEnded is the end:
	// the screen hands on nothing more, and its terminal is lost. Any other is a restart: the
	// screen goes on, begun again empty, with every byte still handed on, and what
	// subscribers were sent before no longer adds up to what it holds. Each failure is
	// reported by a new value.
	Fault() error
	// Memory is what the screen and its scrollback hold, in bytes.
	Memory() uint64
	Close()
}

// turns is a screen whose snapshots are made a few at a time among all the terminals of a
// holder. Turn waits for this screen's turn, and done gives it up; TryTurn takes one only if
// it is free at once; Composed is Snapshot for whoever has the turn, and waits for no other
// terminal. The holder waits for a turn holding nothing of the terminal's, so that a terminal
// whose snapshot waits behind others goes on reading its program, taking a size and ending;
// and it waits for the terminal holding no turn, so that a terminal that is slow to be had
// keeps no other from its snapshots.
type turns interface {
	Turn() (done func())
	TryTurn() (done func(), ok bool)
	Composed() []byte
}

// NewScreen makes the emulator of a new terminal. The emulator bounds its own memory, a
// terminal's and all of them together, and says which bound a terminal it refuses would pass
// (screen.ErrSize, screen.ErrFull).
type NewScreen func(cols, rows uint16) (Screen, error)

// Emulator is the emulator of a holder process: every terminal's screen is made in one pool,
// which bounds what each holds and what all hold together. done frees them all. The emulator
// is compiled from now on, not when the first terminal opens, which would wait for it.
func Emulator(lim screen.Limits) (make NewScreen, done func()) {
	return emulatorOf(screen.NewPool(lim))
}

type pool interface {
	Warm()
	New(cols, rows uint16) (*screen.Screen, error)
	Close()
}

func emulatorOf(p pool) (make NewScreen, done func()) {
	go p.Warm()
	return func(cols, rows uint16) (Screen, error) {
		s, err := p.New(cols, rows)
		if err != nil {
			// Not s itself: a nil *screen.Screen in the interface would pass for a screen.
			return nil, err
		}
		return s, nil
	}, p.Close
}
