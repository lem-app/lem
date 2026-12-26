// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

// The protocol between the engine and the holder. Both ends are the same binary only until an
// upgrade leaves an old holder running under a new engine, so every connection opens with the
// version and a holder refuses one it does not speak.
//
// A frame is one type byte, a four-byte big-endian length and that many bytes. A connection's
// first frame is msgHello, which names what the connection is for; it never changes after.
const (
	Version = 2

	// No frame is longer.
	MaxFrame = 256 << 10
	// A snapshot goes out in pieces of at most this many bytes, each ending between two
	// characters of its text: a piece can be passed on to a browser as it is.
	SnapshotPiece = 32766
	// The most input a typist sends ahead of what the holder has said the terminal took. The
	// holder reads a typist's connection without waiting, so that a signal or a resize is
	// never behind input; this is what keeps what it then holds for a program that is not
	// reading to a bound, with nothing of the input dropped.
	InputWindow = 256 << 10
)

const (
	// Engine to holder, on any connection.
	msgHello byte = 1
	// Engine to holder, on a control connection; each is answered by msgOK or msgErr.
	msgCreate byte = 2
	msgList   byte = 3
	msgClose  byte = 4
	msgStatus byte = 5
	msgStats  byte = 6
	// The folder a terminal's program in front works in, and the user's home (folderMsg).
	msgFolder byte = 7
	// The terminal a process runs in (pidMsg), answered by its idMsg.
	msgWhose byte = 8
	// Engine to holder, on a typist's connection only. A viewer's connection has none: any
	// frame on it after the hello is refused and ends it.
	// A resize the terminal cannot take changes nothing, and is answered to that typist with a
	// msgSize of the size the terminal kept.
	msgInput  byte = 16
	msgResize byte = 17
	msgSignal byte = 18
	// Engine to holder, on a subscription of frames (helloMsg.Rows), a viewer's too: the
	// browser has drawn the frame named, and how often it draws (rowsAckMsg). Nothing else
	// may come on a viewer's.
	msgRowsAck byte = 19
	// Engine to holder, on a subscription of frames, a viewer's too: an ask of history or
	// find (screen.Ask's form), answered by msgRowsAnswer.
	msgRowsAsk byte = 20
	// A typist's page colours: exactly ColoursLen bytes (colours.go).
	msgColours byte = 21

	// Holder to engine.
	msgOK  byte = 32
	msgErr byte = 33
	// On a subscription. msgSnap opens a snapshot and says how many bytes of msgSnapData carry
	// it; what follows is the terminal's output from the snapshot's offset on. A second msgSnap
	// replaces everything before it: the subscriber had fallen behind. While the program is in
	// the middle of a string too long for the holder to keep, a snapshot comes alone and says
	// so, with no output after it, and the next thing sent is another snapshot, once the
	// string has ended: a subscriber is never sent bytes that start inside a sequence.
	msgSnap     byte = 34
	msgSnapData byte = 35
	msgOutput   byte = 36
	msgSize     byte = 37
	msgExit     byte = 38
	// To a typist: so many more bytes of its input have been written to the terminal.
	msgTaken byte = 39
	// To a typist, never to a viewer: a text the program asked to put on the clipboard, as the
	// screen read it out of the output. The holder passes it on and decides nothing: whether
	// it reaches anyone's clipboard is the engine's to say.
	msgCopy byte = 40
	// On a subscription of frames, in place of msgSnap, msgSnapData and msgOutput: a piece of a
	// frame of the row stream (screen.Frame), a flag byte first, 1 on its last piece.
	msgRows byte = 41
	// An answer of history or find (screen.Answer's form), in pieces as msgRows: a flag byte
	// first, 1 on its last.
	msgRowsAnswer byte = 42
	// On a subscription of frames: the program rang the bell. No more than one in bellEvery,
	// the rest dropped, and none that would wait behind anything.
	msgBell byte = 43
)

// RowsPiece is the most of a frame one msgRows carries.
// The DAT that carries a piece on to the browser adds a head of two bytes to it, and
// is at most 32768 bytes (wire.MaxSnapshotChunk).
const RowsPiece = 32766

const (
	roleControl = "control"
	roleType    = "type"
	roleView    = "view"
)

type helloMsg struct {
	V    int    `json:"v"`
	Role string `json:"role"`
	ID   string `json:"id,omitempty"`
	// On a subscription: the engine attaches it for a guest, not for the owner. The snapshots
	// it holds are counted against the guests' bound. An engine that does not say so has every
	// subscription counted as the owner's, and a holder that does not read it counts them as
	// it always did.
	Guest bool `json:"guest,omitempty"`
	// On a subscription: the engine takes frames of the screen, ready to draw, in place of a
	// snapshot and the output after it. RowsFrom is the frame its browser holds, which the
	// first frame may build on; 0 for none. A holder that does not say Rows in its Info has
	// no frames, and is not asked for them.
	// The version of the frames asked for, of those the holder's Info lists, and the frame the
	// browser holds: its screen's epoch and its number.
	Rows      int    `json:"rows,omitempty"`
	RowsEpoch uint64 `json:"rows_epoch,omitempty"`
	RowsFrom  uint64 `json:"rows_from,omitempty"`
}

// RowsVersion is the version of the frames this holder makes.
const RowsVersion = 1

type rowsAckMsg struct {
	Seq uint64 `json:"seq"`
	// How often the browser draws, in milliseconds.
	Draw int `json:"draw_ms,omitempty"`
	// The browser's rows are not the screen's (a frame's digest said so): it asks for a
	// whole frame, which is sent no more often than every two seconds.
	Whole bool `json:"whole,omitempty"`
}

// Info identifies one run of the holder: a terminal recorded under another is lost.
type Info struct {
	V     int   `json:"v"`
	PID   int   `json:"pid"`
	Start int64 `json:"start"`
	// False in a build without an emulator: the holder answers and creates nothing.
	Emulator bool `json:"emulator"`
	// The holder counts the snapshots guests' subscriptions hold apart from the owner's
	// (helloMsg.Guest). A holder that does not say so counts them all as one.
	Guests bool `json:"guests,omitempty"`
	// The versions of frames of the screen the holder sends, on a subscription that asks for
	// one (helloMsg.Rows): bit v for version v.
	Rows uint32 `json:"rows,omitempty"`
	// The holder takes a typist's page colours (msgColours) and answers colour queries from
	// them. One that does not say so is sent none.
	Colours bool `json:"colours,omitempty"`
	// The holder answers msgFolder. One that does not say so is not asked.
	Folders bool `json:"folders,omitempty"`
	// The holder answers msgWhose. One that does not say so is not asked.
	Whose bool `json:"whose,omitempty"`
	// The holder says which program in front a folder is (folderMsg.Front). One that does not
	// never has a multiplexer in front asked where its pane is.
	Fronts bool `json:"fronts,omitempty"`
}

// Lacks names what this engine would use that the holder does not offer: a holder of the same
// protocol that an update left running from an older release. Its restart brings one that does.
func (i Info) Lacks() []string {
	var out []string
	if !i.Whose {
		out = append(out, "agents")
	}
	if !i.Folders {
		out = append(out, "folders")
	}
	if !i.Fronts {
		out = append(out, "fronts")
	}
	if i.Emulator && !i.Colours {
		out = append(out, "colours")
	}
	if i.Emulator && i.Rows&(1<<RowsVersion) == 0 {
		out = append(out, "frames")
	}
	return out
}

// The answer to msgFolder: both absolute, as the holder read them.
type folderMsg struct {
	Folder string `json:"folder"`
	Home   string `json:"home"`
	// The process ID of the foreground job's leader when Folder is its folder; none when it is
	// the shell's, and from a holder older than this field. The engine asks a program it knows,
	// a terminal multiplexer, where its own pane in front is.
	Front int `json:"front,omitempty"`
}

type createMsg struct {
	ID   string `json:"id"`
	Cwd  string `json:"cwd,omitempty"`
	Cols uint16 `json:"cols"`
	Rows uint16 `json:"rows"`
}

type pidMsg struct {
	PID int `json:"pid"`
}

type idMsg struct {
	ID string `json:"id"`
}

type sizeMsg struct {
	Cols uint16 `json:"cols"`
	Rows uint16 `json:"rows"`
}

type signalMsg struct {
	Name string `json:"name"`
}

// TermInfo is one terminal as the holder knows it.
type TermInfo struct {
	ID      string `json:"id"`
	Running bool   `json:"running"`
	// The holder ended the terminal itself, because its screen failed: the shell did not exit.
	Lost bool `json:"lost,omitempty"`
	// Set when the shell exited by itself; a shell ended by a signal has Signal instead.
	ExitCode *int   `json:"exit_code,omitempty"`
	Signal   string `json:"signal,omitempty"`
	Cols     uint16 `json:"cols"`
	Rows     uint16 `json:"rows"`
	// How many bytes of the shell's output reached the screen.
	Output uint64 `json:"output"`
	// How many of them came after the last place between two sequences: the length so far of
	// what the program has begun and not ended. Past what the holder keeps it is a string,
	// and a new subscriber is sent nothing of it until it has ended.
	Unfinished  uint64 `json:"unfinished,omitempty"`
	Subscribers int    `json:"subscribers"`
}

type listMsg struct {
	Info
	Terminals []TermInfo `json:"terminals"`
}

// Stats is the holder's account of the memory it holds for subscribers and screens.
type Stats struct {
	Terminals int `json:"terminals"`
	// Bytes waiting for subscribers now, the most that ever waited, and the most that ever
	// waited for one terminal's.
	Queued           int64 `json:"queued"`
	QueuedPeak       int64 `json:"queued_peak"`
	QueuedPeakOfTerm int64 `json:"queued_peak_of_terminal"`
	// The screens' own account of their memory.
	Screens uint64 `json:"screens"`
	// Snapshots sent to subscribers that had fallen behind.
	Resyncs int64 `json:"resyncs"`
	// Times a typist fell behind for want of room that others' output held, not for what
	// waited for it alone: what viewers or other terminals cost it.
	TypistsCrowdedOut int64 `json:"typists_crowded_out"`
	// Bytes of snapshots on their way to subscribers now, and the most there ever were.
	Snapshots     int64 `json:"snapshots"`
	SnapshotsPeak int64 `json:"snapshots_peak"`
	// Snapshots made for viewers.
	ViewerSnapshots int64 `json:"viewer_snapshots"`
	// Times a screen failed and was begun again empty.
	ScreenRestarts int64 `json:"screen_restarts"`
}

type snapMsg struct {
	Cols   uint16 `json:"cols"`
	Rows   uint16 `json:"rows"`
	Offset uint64 `json:"offset"`
	Bytes  int    `json:"bytes"`
	Title  string `json:"title,omitempty"`
	Status string `json:"status,omitempty"`
	// The screen as it stood before a string the program has not ended: nothing follows
	// until it has.
	Held bool `json:"held,omitempty"`
}

type takenMsg struct {
	Bytes int `json:"bytes"`
}

type exitMsg struct {
	ExitCode *int   `json:"exit_code,omitempty"`
	Signal   string `json:"signal,omitempty"`
}

// Code says why the holder refused.
type Code string

const (
	CodeInvalid     Code = "invalid"
	CodeNotFound    Code = "not_found"
	CodeUnsupported Code = "unsupported"
	CodeExhausted   Code = "exhausted"
	CodeRefused     Code = "refused"
	CodeVersion     Code = "version"
	CodeInternal    Code = "internal"
)

// Error is a refusal by the holder. Its text never holds anything a terminal showed or took.
type Error struct {
	Code Code   `json:"code"`
	Msg  string `json:"msg"`
	// With CodeVersion, the version the holder speaks.
	V int `json:"v,omitempty"`
}

func (e *Error) Error() string { return "holder: " + string(e.Code) + ": " + e.Msg }

func errf(code Code, format string, args ...any) *Error {
	return &Error{Code: code, Msg: fmt.Sprintf(format, args...)}
}

// CodeOf is "" for an error the holder did not send: it could not be reached, or the answer
// could not be read.
func CodeOf(err error) Code {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

func frame(typ byte, payload []byte) []byte {
	b := make([]byte, 5+len(payload))
	b[0] = typ
	binary.BigEndian.PutUint32(b[1:], uint32(len(payload)))
	copy(b[5:], payload)
	return b
}

func jsonFrame(typ byte, v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err) // every message type here marshals
	}
	return frame(typ, b)
}

var errFrameTooLong = errors.New("holder: frame longer than the protocol allows")

func readFrame(r io.Reader) (byte, []byte, error) {
	var h [5]byte
	if _, err := io.ReadFull(r, h[:]); err != nil {
		return 0, nil, err
	}
	n := binary.BigEndian.Uint32(h[1:])
	if n > MaxFrame {
		return 0, nil, errFrameTooLong
	}
	p := make([]byte, n)
	if _, err := io.ReadFull(r, p); err != nil {
		return 0, nil, err
	}
	return h[0], p, nil
}
