// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"slices"
	"strconv"
	"unicode/utf8"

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
//   - Bytes past ASCII are handed on only where they are text to xterm.js
//     whatever it makes of them. It reads a character that a write cut in
//     two differently from one that arrived whole: it can lose the
//     character, or make another of it and of the bytes after. Outside a
//     sequence and inside a string's text that changes what is drawn. Inside
//     a sequence's head it would change what the sequence is, so there CAN
//     goes out in the bytes' place, which ends the sequence in xterm.js as
//     the character would have had it arrived whole; and a string whose
//     number has such bytes in it is taken out like a clipboard one.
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
	// The bytes an escape, control or device control sequence may spend
	// before its last byte or its string. xterm.js acts on one of any
	// length: it passes over NUL and other controls inside, and over a
	// parameter's leading zeros. It keeps 32 parameters, and the longest
	// that programs send, a run of colours, is a few hundred bytes. A head
	// that passes this is ended with CAN for the readers and the library
	// alike, so that neither acts on it.
	headMax = 4096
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
	markSave        markKind = iota // before the sequence's last byte: what it saves is the state then
	markSwitch                      // before the last byte of one that may switch between the two screens
	markSwitched                    // after it
	markRestore                     // after it
	markSoftReset                   // after it
	markReset                       // after it
	markTitle                       // after the byte that ends a title string
	markKeys                        // after a sequence that would change how keys are encoded
	markStatusAsked                 // where a program asked whether status reports are taken
)

// A mark is a place in lib where the screen has to look at the library.
type mark struct {
	at   int
	kind markKind
}

type stream struct {
	// Links the program sent (OSC 8), counted.
	links uint64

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
	head  int // the bytes of it read while it was no string
	// The sequence being read is not for the library: its start was taken
	// back from lib, and the rest stays out until it ends.
	drop bool
	// Bytes handed on that the library is not given, all of them before
	// what lib holds: lib is otherwise as long as what was handed on.
	gap int
	// A character was printed and nothing has made xterm.js forget it;
	// and it was an ASCII one, the last code point there was.
	printed, ascii bool
	// loose: the last bytes handed on were no character. A string removed
	// whole from after them must leave something in its place, or they
	// would meet such bytes after it, and the two could open a string.
	loose  bool
	prefix byte
	inter  [2]byte
	ninter int
	params []byte
	over   bool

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
	cursorStyle int    // the last DECSCUSR parameter, -1 for none
}

func (s *stream) init() {
	s.cursorStyle = -1
	s.ground = 0
}

func (s *stream) emit(raw, lib []byte) {
	s.out = append(s.out, raw...)
	s.loose = false
	switch {
	case s.quiet:
	case s.drop:
		s.gap += len(raw)
	default:
		s.lib = append(s.lib, lib...)
	}
}

func (s *stream) mark(at int, kind markKind) {
	if !s.quiet {
		s.marks = append(s.marks, mark{at, kind})
	}
}

// titled notes that the title may have changed, once the library has what
// is in lib so far and the byte that ends the string, which is still to
// come. The library is asked right there, before whatever follows in the
// same output: a reset after it would have emptied the library's title.
func (s *stream) titled() {
	s.mark(len(s.lib)+1, markTitle)
}

func plain(b byte) bool { return b >= 0x20 && b < 0x7f }

// strict holds for the states in which a code point past the 8-bit controls
// ends the sequence: the head of an escape, control or device control
// sequence, and the strings xterm.js reads nothing of.
var strict = func() (t [vtparse.States]bool) {
	for st := range t {
		t[st] = vtparse.Step(vtparse.State(st), vtparse.NonASCII) != vtparse.State(st)
	}
	return t
}()

// head holds for the states in which a sequence that is no string is still
// being read, and whatever ends it may make xterm.js act.
var head = func() (t [vtparse.States]bool) {
	for _, st := range []vtparse.State{
		vtparse.Escape, vtparse.EscapeIntermediate,
		vtparse.CSIEntry, vtparse.CSIParam, vtparse.CSIIntermediate, vtparse.CSIIgnore,
		vtparse.DCSEntry, vtparse.DCSParam, vtparse.DCSIntermediate,
	} {
		t[st] = true
	}
	return t
}()

// cancel ends the sequence being read, for the readers and the library
// alike: where bytes past ASCII stood in it, or where it grew past headMax.
func (s *stream) cancel() {
	s.drop = false
	s.emit([]byte{can}, []byte{can})
	s.st = vtparse.Ground
	s.printed, s.ascii = false, false
}

// force makes a place to cut at when lib has grown long without one.
//
// Between sequences that is a long run of text with nothing in it that
// shows a character whole (no control, no two ASCII characters side by
// side): the place is its end, and a mark that comes next is drawn beside
// the last character where it would have joined it.
//
// Inside the head of a sequence the place is the sequence's start, and the
// head, which is short, stays for the library: the readers may act on the
// sequence when it ends, and the library has to act with them.
//
// Inside a string the place is the string's start, and the library gets
// nothing of the string: a screen that had taken half of it could not be
// described from the place before it. What a snapshot then lacks is what
// xterm.js makes of a string of more than tailMax bytes: a title, a link's
// address, a colour of the palette, an answer to a device control string.
// Nothing of those decides where later output is drawn.
func (s *stream) force() {
	if s.st == vtparse.Ground {
		s.ground = len(s.lib)
		return
	}
	if head[s.st] && !s.drop {
		s.ground = min(max(s.seqAt, s.ground, 0), len(s.lib))
		return
	}
	at := min(max(s.seqAt, s.ground, 0), len(s.lib))
	s.gap += len(s.lib) - at
	s.lib = s.lib[:at]
	for len(s.marks) > 0 && s.marks[len(s.marks)-1].at > at {
		s.marks = s.marks[:len(s.marks)-1]
	}
	s.ground, s.seqAt, s.drop = at, at, true
}

// feed reads p. Bytes of a character that has not ended, and the first few
// of an OSC whose number is not known yet, are kept back.
//
// Between sequences, a run of text and of the controls that leave the parser
// there is taken whole: most output is that, a line feed and a carriage
// return included. What the run does is what reading it a code point at a
// time does (feedSlow); the tests hold the two to each other.
func (s *stream) feed(p []byte) {
	for i := 0; i < len(p); i++ {
		if s.st == vtparse.Ground && s.nmb == 0 && !s.drop && s.osc.phase == oscNone && inRun[p[i]] {
			if j := s.run(p, i); j > i {
				i = j - 1
				continue
			}
		}
		i = s.byte(p, i)
	}
}

// feedSlow is feed one code point at a time: the reading the run is held to.
func (s *stream) feedSlow(p []byte) {
	for i := 0; i < len(p); i++ {
		i = s.byte(p, i)
	}
}

// inRun holds for the bytes a run between sequences may begin with: ASCII
// text, the C0 controls but ESC, which leave the parser between sequences,
// and the first byte of a character past ASCII. DEL is not one: it does
// nothing, and leaves the last character as it was.
var inRun = func() (t [256]bool) {
	for b := range 0x7f {
		t[b] = b != esc
	}
	for b := 0xc2; b <= 0xf4; b++ {
		t[b] = true
	}
	return t
}()

// run takes the run that starts at p[i], with the stream between sequences
// and characters, and returns where it ends: i when it is none. Each code
// point of it does what step and settle would do with it: a control makes
// the place after it one to cut at, and so does an ASCII character the place
// before it when the code point before was one too. A character past ASCII
// is in the run only whole, as xterm.js reads it, and only where it is text
// to xterm.js: not an 8-bit control, and not U+FEFF, which it drops.
func (s *stream) run(p []byte, i int) int {
	base, g, printed, ascii := len(s.lib), s.ground, s.printed, s.ascii
	j := i
	for j < len(p) {
		b := p[j]
		at := base
		if !s.quiet {
			at += j - i
		}
		switch {
		case b >= 0x20 && b < 0x7f:
			if ascii && !s.quiet {
				g = at
			}
			printed, ascii = true, true
			j++
			continue
		case b < 0x20 && b != esc:
			printed, ascii = false, false
			g = at
			if !s.quiet {
				g++
			}
			j++
			continue
		case b >= 0xc2 && b <= 0xf4:
			c, n := utf8.DecodeRune(p[j:])
			if n > 1 && c > 0x9f && c != 0xfeff {
				printed, ascii = true, false
				j += n
				continue
			}
		}
		break
	}
	if j > i {
		s.emit(p[i:j], p[i:j])
		s.ground, s.printed, s.ascii = g, printed, ascii
	}
	return j
}

// byte reads the code point p[i] is part of, one byte of it, and returns
// the index of the last byte taken: i, or i-1 when p[i] is to be read again.
func (s *stream) byte(p []byte, i int) int {
	b := p[i]
	if head[s.st] {
		if s.head >= headMax && s.nmb == 0 && b != esc {
			// In this byte's place: nothing more is handed on than
			// was written.
			s.cancel()
			s.settle()
			return i
		}
		s.head++
	}
	c, ok, again := s.dec.Byte(b)
	if again {
		// No place to cut at between the bytes of a character that
		// broke off and the byte that broke it: to a reader of the
		// bytes before, the character is still open there.
		s.junk()
		return i - 1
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
	return i
}

var nul [8]byte

// junk disposes of bytes that are no code point to xterm.js, which drops
// them: a character that broke off, an overlong form, a stray byte. They
// stay where they were in the stream, inside a string as outside one.
func (s *stream) junk() {
	b := s.mb[:s.nmb]
	s.nmb = 0
	switch {
	case s.osc.phase == oscRemove:
	case s.osc.phase == oscNumber:
		// xterm.js passes over them whole, and cut in two can read a
		// character of them, which would end the number.
		s.osc.num = -1
		s.remove()
	case strict[s.st]:
		s.cancel()
	default:
		// The library is not shown them: it reads some bytes that are no
		// character as 8-bit controls, which xterm.js does not, and would
		// go into a string the frame never saw. NUL does nothing in either
		// and keeps the count of bytes.
		s.emit(b, nul[:len(b)])
		// The ASCII character before them is no longer the last thing
		// handed on, so the place before the next one is not between two.
		s.ascii = false
		s.loose = true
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
	s.step(c, raw)
	if s.st == vtparse.Ground {
		s.drop = false
	}
}

func (s *stream) step(c rune, raw []byte) {
	prev := s.st
	if c > 0x9f && strict[prev] {
		s.cancel()
		return
	}
	begins := c == esc || (c >= 0x80 && c <= 0x9f)
	if begins {
		// Whatever was being kept from the library ends here, and this
		// is the library's again.
		s.drop = false
		s.head = 0
	}
	next := vtparse.Step(prev, c)
	if begins && next != vtparse.Ground {
		s.seqAt = len(s.lib)
	}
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
		s.osc.bare = c == c1OSC && prev == vtparse.Ground && !s.loose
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
	// The end of a sequence the library got nothing of does nothing there.
	kept := !s.drop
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
		s.ninter = 0
	case c == c1CSI, c == '[' && prev == vtparse.Escape:
		s.prefix, s.ninter, s.params, s.over = 0, 0, s.params[:0], false
	case next == vtparse.Ground && c >= 0x30 && c <= 0x7e && kept:
		switch prev {
		case vtparse.Escape, vtparse.EscapeIntermediate:
			s.escFinal(byte(c), at)
		case vtparse.CSIEntry, vtparse.CSIParam, vtparse.CSIIntermediate:
			s.csiFinal(byte(c), at)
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

// escFinal and csiFinal take the last byte of a sequence, which is at at in
// lib. What a sequence saves is the state when that byte is reached: a
// control character inside the sequence has been carried out by then.
func (s *stream) escFinal(f byte, at int) {
	if s.ninter != 0 {
		return
	}
	switch f {
	case '7':
		s.mark(at, markSave)
	case '8':
		s.mark(len(s.lib), markRestore)
	case 'c':
		// A full reset ends the cursor's style and every status record,
		// as it does in the frame. Not the title: xterm.js keeps the one
		// it has until the program sets another, so the library's, which
		// the reset empties, is not asked for here.
		s.cursorStyle = -1
		if s.state != "" || s.status != "" {
			s.status, s.state, s.statusSet = "", "", true
		}
		s.mark(len(s.lib), markReset)
	}
}

func (s *stream) csiFinal(f byte, at int) {
	if f == 'u' && (s.prefix == '>' || s.prefix == '=' || s.prefix == '<') {
		// The kitty keyboard protocol, however long its parameters: the library reads a
		// sequence this stream no longer keeps, and the page encodes keys the older way alone.
		s.mark(len(s.lib), markKeys)
		return
	}
	if s.over || s.ninter > len(s.inter) {
		return
	}
	inter := string(s.inter[:s.ninter])
	switch {
	case s.prefix == 0 && inter == "" && f == 's':
		s.mark(at, markSave)
	case s.prefix == 0 && inter == "" && f == 'u':
		s.mark(len(s.lib), markRestore)
	case s.prefix == '?' && inter == "" && (f == 'h' || f == 'l'):
		// 1048 saves and restores the cursor; 1049 does too, around the
		// switch to the other screen.
		n := s.numbers()
		switches := slices.Contains(n, 47) || slices.Contains(n, 1047) || slices.Contains(n, 1049)
		if switches {
			s.mark(at, markSwitch)
		}
		if slices.Contains(n, 1048) || slices.Contains(n, 1049) {
			if f == 'h' {
				s.mark(at, markSave)
			} else {
				s.mark(len(s.lib), markRestore)
			}
		}
		if switches {
			s.mark(len(s.lib), markSwitched)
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
		case c > 0x9f:
			// A character ends the number for xterm.js when it arrives
			// whole, and may be lost when a write cuts it, leaving the
			// digits around it to be read as one number.
			o.num = -1
			s.remove()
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
		switch {
		case s.quiet:
		case s.drop:
			s.gap += len(lib)
		default:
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
	if o.num == 8 && o.digits > 0 {
		s.links++
	}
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
			s.titled()
		}
		return false
	case oscRemove:
		if done && o.num == 52 {
			if !o.long {
				if text, ok := copyText(o.text); ok {
					s.copies = append(s.copies, text)
				} else if copyOver(o.text) {
					// Kept whole, yet more text than the frame takes: as one too long to keep.
					s.copies = append(s.copies, []byte{})
				}
			} else if _, ok := copyTargets(o.text); ok {
				// Too long to take: the frame is told nothing was copied.
				s.copies = append(s.copies, []byte{})
			}
		}
	case oscStatus:
		s.printed, s.ascii = false, false
		if done && string(o.text) == "?" {
			// Marked rather than answered here, so that the answer goes out in its place
			// among the library's answers to the queries around it.
			s.mark(len(s.lib), markStatusAsked)
		}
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
			s.titled()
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
	payload, ok := copyTargets(text)
	if !ok {
		return nil, false
	}
	return osc52.Text(payload)
}

// copyOver says whether a clipboard write is strict base64 of more text than the frame takes:
// a payload of up to MaxPayload digits decodes to as much as two bytes past MaxText, which
// term.js refuses with its word that nothing was copied.
func copyOver(text []byte) bool {
	payload, ok := copyTargets(text)
	if !ok || !osc52.Strict(payload) {
		return false
	}
	n := len(payload) / 4 * 3
	for i := len(payload) - 1; i >= 0 && payload[i] == '='; i-- {
		n--
	}
	return n > osc52.MaxText
}

// copyTargets is the payload of a clipboard write whose targets the frame
// takes: of the known letters, naming the clipboard or nothing.
func copyTargets(text []byte) ([]byte, bool) {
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
	return payload, true
}

// statusAnswer is the answer to OSC 7501's query: coding agents report their state only to a
// terminal that answers it. It is fixed, and holds nothing of the query or of any report. It
// claims the states the frame takes (statusStates) and the three kinds, which the frame
// accepts as a blocked state of any kind.
const statusAnswer = "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\"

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
