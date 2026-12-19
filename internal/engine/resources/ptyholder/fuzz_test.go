// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"github.com/lem-app/lem/internal/engine/resources/screen"
	"io"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// noPanic fails the test with the input that made the code under it panic: a run in a
// container leaves no file behind to find it in.
func noPanic(t *testing.T, input []byte) {
	if r := recover(); r != nil {
		t.Fatalf("panic: %v\ninput: %q", r, input)
	}
}

func frames(fs ...[]byte) []byte { return bytes.Join(fs, nil) }

// Whatever bytes arrive, a frame is read into no more memory than a frame may be, and what
// was read is what was sent.
func FuzzReadFrame(f *testing.F) {
	f.Add([]byte{})
	f.Add(frame(msgInput, []byte("ls\n")))
	f.Add(frames(jsonFrame(msgHello, helloMsg{V: Version, Role: roleControl}), jsonFrame(msgList, struct{}{})))
	f.Add([]byte{msgInput, 0xff, 0xff, 0xff, 0xff, 1, 2, 3})
	f.Add([]byte{msgInput, 0, 4, 0, 1})
	f.Add([]byte{msgInput, 0, 4, 0, 0, 'x'})
	f.Add(frame(msgOutput, make([]byte, MaxFrame)))
	f.Fuzz(func(t *testing.T, data []byte) {
		defer noPanic(t, data)
		r := bytes.NewReader(data)
		for {
			before := r.Len()
			typ, body, err := readFrame(r)
			if cap(body) > MaxFrame {
				t.Fatalf("a frame of %d bytes was made room for; input: %q", cap(body), data)
			}
			if err != nil {
				if body != nil {
					t.Fatalf("a frame that failed (%v) was handed on; input: %q", err, data)
				}
				return
			}
			at := len(data) - before
			if typ != data[at] || !bytes.Equal(body, data[at+5:at+5+len(body)]) || before-r.Len() != 5+len(body) {
				t.Fatalf("frame at %d read as type %d with %d bytes; input: %q", at, typ, len(body), data)
			}
		}
	})
}

// reached records what a connection's messages came to.
type reached struct {
	control       int
	subscribed    int
	view          bool
	keys, resized int
	signalled     int
	left          int
}

func (r *reached) info() Info { return Info{V: Version, PID: 1, Start: 1, Emulator: true} }
func (r *reached) create(m createMsg) (TermInfo, *Error) {
	r.control++
	return TermInfo{ID: m.ID, Running: true, Cols: m.Cols, Rows: m.Rows}, nil
}
func (r *reached) list() listMsg {
	r.control++
	return listMsg{Info: r.info(), Terminals: []TermInfo{}}
}
func (r *reached) closeTerm(string) { r.control++ }
func (r *reached) status(id string) (TermInfo, bool) {
	r.control++
	return TermInfo{ID: id}, len(id)%2 == 0
}
func (r *reached) stats() Stats { r.control++; return Stats{} }
func (r *reached) folder(string) (folderMsg, *Error) {
	r.control++
	return folderMsg{Folder: "/", Home: "/"}, nil
}
func (r *reached) whose(int) (idMsg, *Error) { r.control++; return idMsg{ID: fuzzTerm}, nil }
func (r *reached) subscribe(_ io.ReadWriter, _ string, view, _ bool) (subscription, *Error) {
	r.subscribed++
	r.view = view
	return r, nil
}
func (r *reached) typed(p []byte) bool        { r.keys++; return len(p)%7 != 6 }
func (r *reached) resize(uint16, uint16)      { r.resized++ }
func (r *reached) signal(string)              { r.signalled++ }
func (r *reached) colours(screen.PageColours) {}
func (r *reached) leave()                     { r.left++ }

type duplex struct {
	io.Reader
	io.Writer
}

const fuzzTerm = resource.PrefixTerminal + "_01HZX8K4M2N6P9Q3R5S7T1V0WY"

// Whatever a connection sends, it is held to the role its first message named: a viewer's
// reaches nothing that types, sizes or signals, a control connection reaches no terminal's
// input, and every answer is a frame the engine can read.
func FuzzConverse(f *testing.F) {
	if !resource.ParseID(resource.PrefixTerminal, fuzzTerm) {
		f.Fatalf("%s is no terminal's id: the seeds would reach nothing", fuzzTerm)
	}
	hello := func(role, id string) []byte { return jsonFrame(msgHello, helloMsg{V: Version, Role: role, ID: id}) }
	typing := frames(frame(msgInput, []byte("rm -rf x\n")), jsonFrame(msgResize, sizeMsg{Cols: 100, Rows: 30}), jsonFrame(msgSignal, signalMsg{Name: "KILL"}))
	f.Add(frames(hello(roleControl, ""), jsonFrame(msgCreate, createMsg{ID: fuzzTerm, Cols: 80, Rows: 24}), jsonFrame(msgList, struct{}{}),
		jsonFrame(msgStatus, idMsg{ID: fuzzTerm}), jsonFrame(msgStats, struct{}{}), jsonFrame(msgClose, idMsg{ID: fuzzTerm})))
	f.Add(frames(hello(roleControl, ""), typing))
	f.Add(frames(hello(roleType, fuzzTerm), typing))
	f.Add(frames(hello(roleView, fuzzTerm), typing))
	f.Add(frames(hello(roleView, fuzzTerm), jsonFrame(msgHello, helloMsg{V: Version, Role: roleType, ID: fuzzTerm}), typing))
	f.Add(frames(hello(roleView, "term_x"), typing))
	f.Add(frames(hello("owner", fuzzTerm), typing))
	f.Add(frames(jsonFrame(msgHello, helloMsg{V: Version + 1, Role: roleType, ID: fuzzTerm}), typing))
	f.Add(frames(jsonFrame(msgHello, map[string]any{"v": Version, "role": []string{roleView, roleType}, "id": fuzzTerm}), typing))
	f.Add(frames([]byte(`{"v":1,"role":"view","role":"type","id":"`+fuzzTerm+`"}`), typing))
	f.Add(frames(frame(msgHello, []byte(`{"v":1,"role":"view","role":"type","id":"`+fuzzTerm+`"}`)), typing))
	f.Add(frames(frame(msgHello, []byte(`{"v":1,"Role":"type","role":"view","id":"`+fuzzTerm+`"}`)), typing))
	f.Add(typing)
	f.Fuzz(func(t *testing.T, data []byte) {
		defer noPanic(t, data)
		var r reached
		var out bytes.Buffer
		converse(duplex{bytes.NewReader(data), &out}, Version, &r, func(string, ...any) {})
		wrote := r.keys + r.resized + r.signalled
		switch {
		case r.subscribed > 1:
			t.Fatalf("one connection subscribed %d times; input: %q", r.subscribed, data)
		case r.subscribed == 0 && wrote > 0:
			t.Fatalf("a connection with no subscription reached a terminal %d times; input: %q", wrote, data)
		case r.subscribed == 1 && r.view && wrote > 0:
			t.Fatalf("a viewer's connection reached a terminal %d times; input: %q", wrote, data)
		case r.subscribed == 1 && r.control > 0:
			t.Fatalf("a subscription reached the holder's controls; input: %q", data)
		case r.left != r.subscribed:
			t.Fatalf("subscribed %d times and left %d; input: %q", r.subscribed, r.left, data)
		}
		// The role is the first message's and nothing later changes it.
		if typ, body, err := readFrame(bytes.NewReader(data)); wrote > 0 && (err != nil || typ != msgHello || !bytes.Contains(body, []byte(roleType))) {
			t.Fatalf("a terminal was reached by a connection whose first message did not ask to type; input: %q", data)
		}
		for rd := bytes.NewReader(out.Bytes()); rd.Len() > 0; {
			typ, _, err := readFrame(rd)
			if err != nil || (typ != msgOK && typ != msgErr) {
				t.Fatalf("an answer of type %d that cannot be read (%v); input: %q", typ, err, data)
			}
		}
	})
}

// Whatever a holder sends, the engine's end puts a snapshot together from no more than it
// was sent, takes no account of input it did not send, and gives nothing on after the end.
func FuzzViewNext(f *testing.F) {
	snap := func(n int) []byte { return jsonFrame(msgSnap, snapMsg{Cols: 80, Rows: 24, Offset: 7, Bytes: n}) }
	f.Add(frames(snap(5), frame(msgSnapData, []byte("he")), frame(msgSnapData, []byte("llo")), frame(msgOutput, []byte("x"))), 0)
	f.Add(frames(snap(0), jsonFrame(msgSize, sizeMsg{Cols: 9, Rows: 9}), jsonFrame(msgExit, exitMsg{}), frame(msgOutput, []byte("late"))), 0)
	f.Add(frames(snap(3), frame(msgSnapData, []byte("toolong"))), 0)
	f.Add(frames(snap(3), frame(msgOutput, []byte("x"))), 0)
	f.Add(frames(snap(-1)), 0)
	f.Add(frames(snap(1<<40), frame(msgSnapData, []byte("x"))), 0)
	f.Add(frames(snap(4), frame(msgSnapData, []byte("ab")), snap(2), frame(msgSnapData, []byte("cd"))), 0)
	f.Add(frames(snap(2), jsonFrame(msgTaken, takenMsg{Bytes: 3}), frame(msgSnapData, []byte("ab"))), 10)
	f.Add(frames(jsonFrame(msgTaken, takenMsg{Bytes: 11})), 10)
	f.Add(frames(jsonFrame(msgTaken, takenMsg{Bytes: -1})), 10)
	f.Add(frames(jsonFrame(msgTaken, takenMsg{Bytes: 1})), 0)
	f.Add(frames(jsonFrame(msgErr, errf(CodeVersion, "no")), snap(0)), 0)
	f.Add(frames(frame(msgSnapData, []byte("x"))), 0)
	f.Add(frames(frame(msgInput, []byte("x"))), 0)
	f.Add(frames(snap(0), frame(msgCopy, []byte("copied")), frame(msgOutput, []byte("x"))), 10)
	f.Add(frames(snap(0), frame(msgCopy, []byte("copied"))), 0)
	f.Add(frames(snap(2), frame(msgCopy, []byte("copied")), frame(msgSnapData, []byte("ab"))), 10)
	f.Fuzz(func(t *testing.T, data []byte, sent int) {
		defer noPanic(t, data)
		// Once gathered whole, once handed on in pieces: the pieces of a snapshot are no more
		// than its header said, and nothing comes between them.
		for _, pieces := range []bool{false, true} {
			v := &View{r: bytes.NewReader(data), pieces: pieces}
			if sent > 0 {
				v.win = newWindow()
				v.win.out = min(sent, InputWindow)
			}
			given, owed := 0, 0
			for {
				ev, err := v.Next()
				if err != nil {
					break
				}
				given += len(ev.Data)
				if given > len(data) || cap(ev.Data) > 2*len(data)+64 {
					t.Fatalf("%d bytes given on, in room for %d, of %d sent; input: %q", given, cap(ev.Data), len(data), data)
				}
				if ev.Kind < EventSnapshot || ev.Kind > EventSnapshotPiece || (ev.Kind == EventSnapshotPiece) != (owed > 0) {
					t.Fatalf("an event of kind %d with %d bytes of a snapshot owed; input: %q", ev.Kind, owed, data)
				}
				switch {
				case ev.Kind == EventSnapshotPiece:
					if owed -= len(ev.Data); owed < 0 {
						t.Fatalf("pieces past the snapshot's size; input: %q", data)
					}
				case ev.Kind == EventSnapshot && pieces:
					owed = ev.Size
				}
				if !pieces && ev.Kind == EventSnapshot && len(ev.Data) != ev.Size {
					t.Fatalf("a snapshot of %d bytes said to be %d; input: %q", len(ev.Data), ev.Size, data)
				}
				if ev.Kind == EventCopy && sent <= 0 {
					t.Fatalf("a view was given a copy; input: %q", data)
				}
				if ev.Kind == EventExit {
					break
				}
			}
			if v.win != nil {
				if v.win.out < 0 || v.win.out > min(sent, InputWindow) {
					t.Fatalf("%d bytes of input counted as waiting, of %d sent; input: %q", v.win.out, sent, data)
				}
				if v.win.take(1) == nil {
					t.Fatalf("a typist whose subscription ended was let send more; input: %q", data)
				}
			}
		}
	})
}
