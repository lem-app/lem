// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"slices"
	"strconv"

	"github.com/lem-app/lem/internal/engine/resources/internal/osc52"
	"github.com/lem-app/lem/internal/engine/resources/internal/vtparse"
)

// The stream reads a program's output as the frame's xterm.js will, one code
// point at a time, and decides on that reading what is handed on:
//
//   - A clipboard string (OSC 52) is taken out whole, whatever introduced or
//     ended it and wherever it began. A write is reported; a query is not.
//   - A code point that xterm.js takes as an 8-bit control is given to the
//     library in its 7-bit form, which the library takes the same way.
//   - The places where the cursor is saved, restored or reset are marked,
//     because the library does not tell what it saved.
//
// Two copies come out, byte for byte the same length: out for the readers,
// lib for the library.

const (
	// The digits of an OSC's number that are waited for. xterm.js reads
	// any count of them, so 0052 is 52; no real number has more than five,
	// and a string with more than this is taken out like a clipboard one.
	oscDigitsMax = 8
	// The bytes of an OSC kept back while its number is read: xterm.js
	// passes over control characters and broken characters between the
	// digits, so they have to be waited through, and not without end.
	heldMax = 32
	// Bytes of a clipboard string's text kept for its report: the targets,
	// a semicolon and the largest payload the frame takes.
	copyMax = osc52.MaxTargets + 1 + osc52.MaxPayload
	// The frame drops a longer status report whole (term.js STATUS_CAPS).
	statusMax = 4096
	// Parameter bytes of a CSI kept; a longer one is no sequence acted on here.
	paramsMax = 64
)

const (
	can = 0x18
	esc = 0x1b
	bel = 0x07

	c1ST  = 0x9c
	c1CSI = 0x9b
	c1OSC = 0x9d
)

type oscPhase uint8

const (
	oscNone   oscPhase = iota
	oscNumber          // the number is being read; nothing of the string has gone out
	oscPass            // handed on
	oscStatus          // handed on, and kept for the status record
	oscRemove          // taken out
)

type markKind uint8

const (
	markSave      markKind = iota // before the sequence: what it saves is the state then
	markEnter                     // before a sequence that may switch to the alternate screen
	markRestore                   // after it
	markSoftReset                 // after it
	markReset                     // after it
)

// A mark is a place in lib where the screen has to look at the library.
type mark struct {
	at   int
	kind markKind
}

type stream struct {
	st  vtparse.State
	dec vtparse.Decoder
	// The bytes of a character that has begun.
	mb  [4]byte
	nmb int

	out []byte // for the readers; emptied by each Write
	lib []byte // for the library; what it has not been given yet
	// No library is fed: lib and the marks are not kept.
	quiet bool
	// The length of lib at the last place between sequences and
	// characters, or -1 when lib holds none.
	ground int
	marks  []mark

	// The sequence being read.
	seqAt int // where it began in lib
	// A character was printed and nothing has made xterm.js forget it;
	// and it was an ASCII one, the last code point there was.
	printed, ascii bool
	prefix         byte
	inter          [2]byte
	ninter         int
	params         []byte
	over           bool

	osc struct {
		phase  oscPhase
		num    int
		digits int
		bare   bool // nothing of it is in the stream: U+009D between sequences
		held   []byte
		text   []byte
		long   bool
	}

	// What the output asked for.
	copies      [][]byte
	status      string // the last record, as the program wrote it
	state       string // its state, "" for none
	statusSet   bool   // state changed since it was last asked for
	titleSet    bool   // a title string ended, or the terminal was reset
	titleAt     int    // how much of lib the library needs for it
	cursorStyle int    // the last DECSCUSR parameter, -1 for none
}

func (s *stream) init() {
	s.cursorStyle = -1
	s.ground = 0
}

func (s *stream) emit(raw, lib []byte) {
	s.out = append(s.out, raw...)
	if !s.quiet {
		s.lib = append(s.lib, lib...)
	}
}

func (s *stream) mark(at int, kind markKind) {
	if !s.quiet {
		s.marks = append(s.marks, mark{at, kind})
	}
}

// titled notes that the title may have changed, once the library has what
// is in lib so far and so many bytes more.
func (s *stream) titled(more int) {
	s.titleSet, s.titleAt = true, len(s.lib)+more
}

func plain(b byte) bool { return b >= 0x20 && b < 0x7f }

// feed reads p. Bytes of a character that has not ended, and the first few
// of an OSC whose number is not known yet, are kept back.
func (s *stream) feed(p []byte) {
	for i := 0; i < len(p); i++ {
		b := p[i]
		if s.st == vtparse.Ground && s.nmb == 0 && plain(b) {
			j := i + 1
			for j < len(p) && plain(p[j]) {
				j++
			}
			s.emit(p[i:j], p[i:j])
			// Between two of these no character is ever joined.
			if s.ascii || j-i > 1 {
				s.ground = len(s.lib) - 1
			}
			s.printed, s.ascii = true, true
			i = j - 1
			continue
		}
		c, ok, again := s.dec.Byte(b)
		if again {
			s.junk()
			i--
			s.settle()
			continue
		}
		if b >= 0x80 && s.nmb < len(s.mb) {
			s.mb[s.nmb] = b
			s.nmb++
		}
		switch {
		case ok && b < 0x80:
			s.code(c, p[i:i+1])
		case ok:
			n := s.nmb
			s.nmb = 0
			s.code(c, s.mb[:n])
		case !s.dec.Pending():
			s.junk()
		}
		s.settle()
	}
}

// junk disposes of bytes that are no code point to xterm.js, which drops
// them: a character that broke off, an overlong form, a stray byte. They
// stay where they were in the stream, inside a string as outside one.
func (s *stream) junk() {
	b := s.mb[:s.nmb]
	s.nmb = 0
	switch s.osc.phase {
	case oscRemove:
	case oscNumber:
		if s.osc.held = append(s.osc.held, b...); len(s.osc.held) > heldMax {
			s.osc.num = -1
			s.remove()
		}
	default:
		s.emit(b, b)
	}
}

// settle marks the place reached as one a snapshot can be cut at, when it
// is: between sequences and characters, and not after a printed character,
// which the next code point may still join (a combining mark, a variation
// selector, the next part of an emoji sequence). xterm.js forgets the
// character before when it executes a control or dispatches a sequence, so
// the place after one of those is whole; so is the place between two ASCII
// characters. After other text the last place stays where it was until one
// of those comes.
func (s *stream) settle() {
	if s.st == vtparse.Ground && s.nmb == 0 && s.osc.phase == oscNone && !s.printed {
		s.ground = len(s.lib)
	}
}

func (s *stream) code(c rune, raw []byte) {
	prev := s.st
	next := vtparse.Step(prev, c)
	s.st = next
	if prev == vtparse.OSCString {
		if next == vtparse.OSCString && c != c1OSC {
			s.oscPut(c, raw)
			return
		}
		if s.oscEnd(c) {
			return
		}
	}
	if next == vtparse.OSCString {
		s.osc.phase, s.osc.num, s.osc.digits = oscNumber, 0, 0
		s.osc.bare = c == c1OSC && prev == vtparse.Ground
		s.osc.text, s.osc.long = s.osc.text[:0], false
		s.osc.held = append(s.osc.held[:0], raw...)
		return
	}
	lib := raw
	var seven [2]byte
	if c >= 0x80 && c <= 0x9f {
		seven = [2]byte{esc, byte(c) - 0x40}
		lib = seven[:]
	}
	at := len(s.lib)
	s.emit(raw, lib)
	switch {
	case prev != vtparse.Ground && next == vtparse.Ground:
		// A control sequence that was passed over dispatches nothing,
		// and xterm.js still has the character before it.
		if prev != vtparse.CSIIgnore {
			s.printed = false
		}
		s.ascii = false
	case prev != vtparse.Ground || next != vtparse.Ground:
		s.ascii = false
	case c < 0x20 || (c >= 0x80 && c <= 0x9f):
		s.printed, s.ascii = false, false
	case c == 0x7f:
	case c < 0x7f:
		if s.ascii && !s.quiet {
			s.ground = at
		}
		s.printed, s.ascii = true, true
	default:
		s.printed, s.ascii = true, false
	}
	switch {
	case c == esc:
		s.seqAt, s.ninter = at, 0
	case c == c1CSI, c == '[' && prev == vtparse.Escape:
		if c == c1CSI {
			s.seqAt = at
		}
		s.prefix, s.ninter, s.params, s.over = 0, 0, s.params[:0], false
	case next == vtparse.Ground && c >= 0x30 && c <= 0x7e:
		switch prev {
		case vtparse.Escape, vtparse.EscapeIntermediate:
			s.escFinal(byte(c))
		case vtparse.CSIEntry, vtparse.CSIParam, vtparse.CSIIntermediate:
			s.csiFinal(byte(c))
		}
	case next == vtparse.EscapeIntermediate, next == vtparse.CSIIntermediate:
		if c >= 0x20 && c <= 0x2f {
			if s.ninter < len(s.inter) {
				s.inter[s.ninter] = byte(c)
			}
			s.ninter++
		}
	case next == vtparse.CSIParam:
		switch {
		case c >= 0x3c && c <= 0x3f:
			s.prefix = byte(c)
		case c >= 0x30 && c <= 0x3b:
			if len(s.params) < paramsMax {
				s.params = append(s.params, byte(c))
			} else {
				s.over = true
			}
		}
	}
}

func (s *stream) escFinal(f byte) {
	if s.ninter != 0 {
		return
	}
	switch f {
	case '7':
		s.mark(s.seqAt, markSave)
	case '8':
		s.mark(len(s.lib), markRestore)
	case 'c':
		// A full reset ends the cursor's style and every status record,
		// as it does in the frame.
		s.cursorStyle = -1
		if s.state != "" || s.status != "" {
			s.status, s.state, s.statusSet = "", "", true
		}
		s.titled(0)
		s.mark(len(s.lib), markReset)
	}
}

func (s *stream) csiFinal(f byte) {
	if s.over || s.ninter > len(s.inter) {
		return
	}
	inter := string(s.inter[:s.ninter])
	switch {
	case s.prefix == 0 && inter == "" && f == 's':
		s.mark(s.seqAt, markSave)
	case s.prefix == 0 && inter == "" && f == 'u':
		s.mark(len(s.lib), markRestore)
	case s.prefix == '?' && inter == "" && (f == 'h' || f == 'l'):
		// 1048 saves and restores the cursor; 1049 does too, around the
		// switch to the other screen.
		n := s.numbers()
		if f == 'h' && (slices.Contains(n, 47) || slices.Contains(n, 1047) || slices.Contains(n, 1049)) {
			s.mark(s.seqAt, markEnter)
		}
		if slices.Contains(n, 1048) || slices.Contains(n, 1049) {
			if f == 'h' {
				s.mark(s.seqAt, markSave)
			} else {
				s.mark(len(s.lib), markRestore)
			}
		}
	case s.prefix == 0 && inter == "!" && f == 'p':
		s.cursorStyle = -1
		s.mark(len(s.lib), markSoftReset)
	case s.prefix == 0 && inter == " " && f == 'q':
		if n := s.numbers(); len(n) > 0 && n[0] <= 6 {
			s.cursorStyle = n[0]
			if n[0] == 0 {
				s.cursorStyle = -1
			}
		}
	}
}

// numbers are the CSI's parameters; one left out is 0, and a parameter's
// sub-parameters are passed over.
func (s *stream) numbers() []int {
	var out []int
	for _, f := range bytes.Split(s.params, []byte{';'}) {
		if i := bytes.IndexByte(f, ':'); i >= 0 {
			f = f[:i]
		}
		n, _ := strconv.Atoi(string(f))
		out = append(out, n)
	}
	return out
}

// oscPut takes a code point inside an OSC that does not end it.
func (s *stream) oscPut(c rune, raw []byte) {
	o := &s.osc
	switch o.phase {
	case oscNumber:
		o.held = append(o.held, raw...)
		switch {
		case len(o.held) > heldMax:
			// Its number is still open after more bytes than any real
			// string spends on one. No write is reported for it.
			o.num = -1
			s.remove()
		case c < 0x20:
			// xterm.js passes over a control character here.
		case c >= '0' && c <= '9':
			o.digits++
			if o.num = o.num*10 + int(c-'0'); o.digits > oscDigitsMax {
				// Whatever number it would have been, no write is
				// reported for it.
				o.num = -1
				s.remove()
			}
		case c == ';' && o.num == 52 && o.digits > 0:
			s.remove()
		case c == ';' && o.num == 7501:
			s.release(oscStatus)
		default:
			s.release(oscPass)
		}
	case oscRemove:
		if c >= 0x20 && !o.long {
			if len(o.text)+len(raw) > copyMax {
				o.long = true
			} else {
				o.text = append(o.text, raw...)
			}
		}
	case oscStatus:
		if c >= 0x20 && !o.long {
			if len(o.text)+len(raw) > statusMax {
				o.long = true
			} else {
				o.text = append(o.text, raw...)
			}
		}
		s.emit(raw, raw)
	default:
		s.emit(raw, raw)
	}
}

// release hands on what was kept of a string that is no clipboard one.
func (s *stream) release(as oscPhase) {
	o := &s.osc
	lib := o.held
	if len(lib) >= 2 && lib[0] == 0xc2 && lib[1] == c1OSC {
		// Its introducer as the library reads one.
		s.out = append(s.out, lib...)
		if !s.quiet {
			s.lib = append(append(s.lib, esc, ']'), lib[2:]...)
		}
	} else {
		s.emit(lib, lib)
	}
	o.held = o.held[:0]
	o.phase = as
}

// remove begins taking the string out. Unless nothing of it or around it has
// gone out, the readers have the start of a sequence that will now never
// end: CAN ends it for them, doing nothing else, in xterm.js and in the
// library alike.
func (s *stream) remove() {
	o := &s.osc
	if !o.bare {
		s.emit([]byte{can}, []byte{can})
		s.printed, s.ascii = false, false
	}
	o.held = o.held[:0]
	o.phase = oscRemove
}

// oscEnd takes the code point that ends an OSC, or begins another over it,
// and reports whether that code point went with the string. One that did
// not is read on as itself: ESC begins the next sequence, also when a
// backslash follows to make the two a terminator.
func (s *stream) oscEnd(c rune) (taken bool) {
	o := &s.osc
	// xterm.js runs the string's handler when BEL, ESC or U+009C ends it,
	// and not when CAN or SUB does, or another 8-bit control cuts it short.
	done := c == bel || c == esc || c == c1ST
	phase := o.phase
	o.phase = oscNone
	switch phase {
	case oscNumber:
		if o.num == 52 && o.digits > 0 {
			// A clipboard string with no text: gone like the rest.
			if !o.bare {
				s.emit([]byte{can}, []byte{can})
				s.printed, s.ascii = false, false
			}
			o.held = o.held[:0]
			break
		}
		s.release(oscNone)
		s.printed, s.ascii = false, false
		if done && o.digits > 0 && (o.num == 0 || o.num == 2) {
			s.titled(1)
		}
		return false
	case oscRemove:
		if done && o.num == 52 && !o.long {
			if text, ok := copyText(o.text); ok {
				s.copies = append(s.copies, text)
			}
		}
	case oscStatus:
		s.printed, s.ascii = false, false
		if done && !o.long {
			if state, ok := statusState(o.text); ok {
				s.status = string(o.text)
				if state == "none" {
					s.status, state = "", ""
				}
				if state != s.state {
					s.state, s.statusSet = state, true
				}
			}
		}
		return false
	default:
		s.printed, s.ascii = false, false
		if done && o.digits > 0 && (o.num == 0 || o.num == 2) {
			s.titled(1)
		}
		return false
	}
	return c == bel || c == c1ST || c == can || c == 0x1a
}

// copyText is the text of a clipboard write, by the frame's rules
// (term.js programCopy): the targets are of the known letters and name the
// clipboard or nothing, and the payload is strict base64 of UTF-8 no longer
// than the frame takes. A query, whose payload is "?", is no write.
func copyText(text []byte) ([]byte, bool) {
	i := bytes.IndexByte(text, ';')
	if i < 0 || i > osc52.MaxTargets {
		return nil, false
	}
	targets, payload := text[:i], text[i+1:]
	named := len(targets) == 0
	for _, t := range targets {
		switch t {
		case 'c', 's', '0':
			named = true
		case 'p', 'q', '1', '2', '3', '4', '5', '6', '7':
		default:
			return nil, false
		}
	}
	if !named {
		return nil, false
	}
	return osc52.Text(payload)
}

// The states a program can report (term.js PROGRAM_STATES), and the caps a
// record is held to (STATUS_CAPS).
var statusStates = []string{"idle", "working", "blocked", "done", "error"}

var statusCaps = map[string]int{"msg": 2732, "title": 256, "app": 32, "id": 128}

const statusKeyMax = 16

// statusState is the state a record sets, by the frame's rules
// (term.js programStatus): "none" when it clears, and not ok when the frame
// would pass the record over. A query is no record, and only the root
// record, the one with no id, is taken.
func statusState(data []byte) (string, bool) {
	if string(data) == "?" || len(data) > statusMax {
		return "", false
	}
	kv := map[string]string{}
	for _, pair := range bytes.Split(data, []byte{':'}) {
		k, v, ok := bytes.Cut(pair, []byte{'='})
		if !ok || len(k) == 0 || len(k) > statusKeyMax || !all(k, func(b byte) bool { return b >= 'a' && b <= 'z' }) ||
			!all(v, func(b byte) bool {
				return b >= 'A' && b <= 'Z' || b >= 'a' && b <= 'z' || b >= '0' && b <= '9' || bytes.IndexByte([]byte("_.,+/=-"), b) >= 0
			}) {
			continue
		}
		kv[string(k)] = string(v)
	}
	for k, n := range statusCaps {
		if len(kv[k]) > n {
			return "", false
		}
	}
	if kv["id"] != "" {
		return "", false
	}
	state := kv["state"]
	if state == "clear" {
		return "none", true
	}
	for _, s := range statusStates {
		if s == state {
			return state, true
		}
	}
	return "", false
}

func all(b []byte, f func(byte) bool) bool {
	for _, c := range b {
		if !f(c) {
			return false
		}
	}
	return true
}
