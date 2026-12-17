// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"errors"
	"fmt"
	"math/bits"
	"unicode/utf8"
)

// The row stream's wire form, version 1: what a frame carries of a
// terminal's screen, ready to draw, and how a reader that trusts nothing of
// its sender reads it. internal/control/web/rows.js is the browser's reader of
// the same form; protocol/vectors/rows-v1.json holds the cases both are held to.
//
//	frame   = version:u8 flags:u8 epoch:u64 seq base cols rows
//	          cx cy cflags:u8 shape:u8 modes mouse:u8 kitty:u8
//	          [digest:u32] [colours] [title] [status] nstyles style* nlinks link* nops op*
//	colours = set:u8 [fg:rgb] [bg:rgb] [cursor:rgb] n (index:u8 rgb)*   (set: 1 fg, 2 bg, 4 cursor)
//	style   = attrs color color color        (fg, bg, underline)
//	color   = 0 | 1 index:u8 | 2 r:u8 g:u8 b:u8
//	link    = len bytes
//	op      = 1 src dst n                    (move n rows of the base frame)
//	        | 2 y rflags:u8 nruns run*       (a row, whole)
//	        | 3 y x rflags:u8 nruns run*     (the row's cells from column x)
//	run     = style link len text            (style and link: 0 none, else 1-based)
//
// Every number not marked u8, u32 or u64 is an unsigned LEB128 varint of at most 5 bytes; the
// u32 and u64 are little-endian.
//
// epoch names the screen the frames are of: a reader refuses a change to a frame of another
// epoch, so that no frame number kept across a new screen or holder is applied to the wrong
// one. A key frame sets it.
//
// A frame with a digest (flag 8) says what the reader's rows hash to once it is applied: an
// FNV-1a of 32 bits over each row's flags and each cell's characters, width, style and link
// (digestOf). It leaves out the cursor, the modes, the title, the status and the colours. A
// reader whose rows differ marks its view wrong until a whole frame comes, and asks for one.
// Each reader is sent one at least every second while frames come.
//
// colours (flag 16) are what the program set of the colours: the default foreground and
// background, the cursor's, and the palette entries it changed, in ascending order. They
// replace what the reader had; a key frame without them is none. The reader's theme gives
// every colour the program did not set.
//
// Other messages of the stream may come between the pieces that carry a frame (a typist's
// account of its input, a size, a copy): a frame's pieces are in order, and nothing of
// another frame comes between them.
//
// A run's text is its cells, left to right: a UTF-8 character that is not a
// control is a cell one column wide; 0x00 an empty cell; 0x01 and a character
// a cell two columns wide, whose second column is implied; 0x02 the empty
// last column of a row whose wide character went on to the next one; 0x03 and
// a character, one more character of the cell before it, which must hold one.
// Columns after the last run are empty and unstyled.
//
// A key frame (flag 1) is the whole screen: every row it does not send is
// empty, and it has no moves. Any other frame changes the frame named base,
// and is refused by a reader at any other: the moves read the base frame's
// rows, then the rows replace theirs. A row is moved to or sent, not both,
// and at most once; rows are sent in ascending order.
//
// A patch (op 3) replaces the cells of a row from column x for as many
// columns as its runs hold, and the row's flags; the rest of the row stays.
// It goes where a row would, in the same order, onto the row the base frame
// had there or the one moved there, and not in a key frame. Neither of its
// ends may fall inside a wide character of the row it changes.
const (
	rowsVersion = 1

	flagKey     = 1
	flagTitle   = 2
	flagStatus  = 4
	flagDigest  = 8
	flagColours = 16
	flagsKnown  = flagKey | flagTitle | flagStatus | flagDigest | flagColours

	opMove  = 1
	opRow   = 2
	opPatch = 3

	// Row flags: the row goes on in the next one, and the row goes on from
	// the one before: a line the program wrote that was wider than the screen.
	RowWrapped      = 1
	RowContinuation = 2
	rowFlagsKnown   = RowWrapped | RowContinuation

	cellEmpty  = 0x00
	cellWide   = 0x01
	cellHead   = 0x02
	cellJoin   = 0x03
	cellMarkup = 0x20 // the first byte that is a character

	// Cursor flags.
	CursorVisible  = 1
	CursorBlinking = 2
	CursorInView   = 4
	CursorWideTail = 8
	cursorKnown    = CursorVisible | CursorBlinking | CursorInView | CursorWideTail

	// Bounds of a frame, so that a reader's work and memory are known before
	// it reads one.
	wireSideMax     = sideMax
	wireTitleMax    = titleMax
	wireStatusMax   = statusMax
	wireLinkMax     = 2048
	wireJoinMax     = 31 // more characters of one cell
	wireShapeMax    = 3
	wireMouseKnown  = 0x3f
	wireKittyKnown  = 0x1f
	wireRunTextMax  = 4 + (wireJoinMax+1)*4 // bytes of one cell at most
	wireStyleAttrsK = 0x7ff
)

// Modes a browser needs to turn input into what the program expects, and
// to draw: application cursor keys and keypad, bracketed paste, focus
// reports, the wheel as arrow keys on the alternate screen, reverse video,
// the alternate screen showing, and output held by the program (mode 2026).
const (
	ModeCursorKeys = 1 << iota
	ModeKeypad
	ModeBracketedPaste
	ModeFocusReports
	ModeAltScroll
	ModeReverse
	ModeAltScreen
	ModeHeld
	modesKnown = ModeHeld<<1 - 1
)

// A Color is a style's colour: none, an index of the palette, or red, green
// and blue.
type Color struct {
	Tag     byte // 0 none, 1 palette, 2 rgb
	R, G, B byte // the index is R
}

// A Style is how a cell looks: the attributes (bold, italic, faint, blink,
// inverse, invisible, strikethrough, overline, then three bits of underline)
// and its three colours.
type Style struct {
	Attrs          uint16
	Fg, Bg, Underl Color
}

// A Cell is one column of a row as a reader holds it.
type Cell struct {
	// The characters, empty for an empty cell.
	Text string
	// 0 a narrow cell, 1 the first column of a wide one, 2 its second, 3 the
	// empty end of a row whose wide character went on to the next.
	Wide  byte
	Style Style
	Link  string
}

// A Run is a stretch of a row's cells with one style and link.
type Run struct {
	Style Style
	Link  string
	Text  []byte
}

// A Line is one row: its flags, and its runs from the first column.
type Line struct {
	Flags byte
	Runs  []Run
}

// A Cursor is where the cursor is and how it is drawn.
type Cursor struct {
	X, Y  int
	Flags byte
	Shape byte
}

// An RGB is a colour of the program's.
type RGB struct{ R, G, B byte }

// Colours are the colours the program set; nil and absent ones are the reader's theme's.
type Colours struct {
	Fg, Bg, Cursor *RGB
	Palette        map[byte]RGB
}

// View is a reader's screen: what the frames read so far make of it.
type View struct {
	Epoch      uint64
	Seq        uint64
	Cols, Rows int
	Cursor     Cursor
	Modes      uint32
	Mouse      byte // tracking in the low three bits, format in the next three
	Kitty      byte
	Title      string
	Status     string
	Colours    Colours
	Lines      []Line
	// The last frame had a digest that these rows do not hash to: the view is wrong, and the
	// reader asks for a whole frame.
	Wrong bool
}

// ErrFrame is wrapped by every reason a frame is refused.
var ErrFrame = errors.New("rows: frame refused")

func refuse(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrFrame, fmt.Sprintf(format, a...))
}

type frameReader struct {
	b   []byte
	at  int
	err error
}

func (r *frameReader) fail(format string, a ...any) {
	if r.err == nil {
		r.err = refuse("at byte %d: %s", r.at, fmt.Sprintf(format, a...))
	}
}

func (r *frameReader) u8() byte {
	if r.err != nil {
		return 0
	}
	if r.at >= len(r.b) {
		r.fail("ends early")
		return 0
	}
	c := r.b[r.at]
	r.at++
	return c
}

// uv reads a varint no greater than most, of no more bytes than most needs: at most 5 for
// a frame's numbers, 8 for an address.
func (r *frameReader) uv(most uint64, what string) uint64 {
	var x uint64
	n := max((bits.Len64(most)+6)/7, 1)
	for i := 0; i < n; i++ {
		c := r.u8()
		if r.err != nil {
			return 0
		}
		x |= uint64(c&0x7f) << (7 * i)
		if c < 0x80 {
			if i > 0 && c == 0 {
				r.fail("%s: a varint longer than it needs to be", what)
				return 0
			}
			if x > most {
				r.fail("%s %d is over %d", what, x, most)
				return 0
			}
			return x
		}
	}
	r.fail("%s: a varint of more than %d bytes", what, n)
	return 0
}

func (r *frameReader) bytes(n int) []byte {
	if r.err != nil {
		return nil
	}
	if len(r.b)-r.at < n {
		r.fail("ends early")
		return nil
	}
	b := r.b[r.at : r.at+n]
	r.at += n
	return b
}

// text reads a string that is UTF-8 with no control characters in it.
func (r *frameReader) text(most uint64, what string) string {
	n := r.uv(most, what+" length")
	b := r.bytes(int(n))
	if r.err != nil {
		return ""
	}
	for len(b) > 0 {
		c, size := utf8.DecodeRune(b)
		if c == utf8.RuneError && size <= 1 {
			r.fail("%s is not UTF-8", what)
			return ""
		}
		if control(c) {
			r.fail("%s holds a control character", what)
			return ""
		}
		b = b[size:]
	}
	return string(r.b[r.at-int(n) : r.at])
}

func control(c rune) bool { return c < 0x20 || (c >= 0x7f && c <= 0x9f) }

func (r *frameReader) color(what string) Color {
	switch tag := r.u8(); tag {
	case 0:
		return Color{}
	case 1:
		return Color{Tag: 1, R: r.u8()}
	case 2:
		b := r.bytes(3)
		if r.err != nil {
			return Color{}
		}
		return Color{Tag: 2, R: b[0], G: b[1], B: b[2]}
	default:
		r.fail("%s colour of kind %d", what, tag)
		return Color{}
	}
}

// Apply reads one frame onto the view. A frame refused leaves the view as it
// was: everything is read and checked before anything of it is kept.
func (v *View) Apply(frame []byte) error {
	r := &frameReader{b: frame}
	if ver := r.u8(); r.err == nil && ver != rowsVersion {
		return refuse("version %d, not %d", ver, rowsVersion)
	}
	flags := r.u8()
	if flags&^flagsKnown != 0 {
		r.fail("unknown flags %#x", flags)
	}
	key := flags&flagKey != 0
	epoch := r.u64()
	seq := r.uv(1<<35-1, "seq")
	base := r.uv(1<<35-1, "base")
	cols := int(r.uv(wireSideMax, "cols"))
	rows := int(r.uv(wireSideMax, "rows"))
	if r.err != nil {
		return r.err
	}
	if cols == 0 || rows == 0 {
		return refuse("a screen of %dx%d", cols, rows)
	}
	if seq == 0 {
		return refuse("frame 0")
	}
	if key && base != 0 {
		return refuse("a key frame with a base")
	}
	if !key {
		if v.Seq != 0 && epoch != v.Epoch {
			return refuse("a change to a frame of screen %x, and the view is of %x", epoch, v.Epoch)
		}
		if v.Seq == 0 || base != v.Seq {
			return refuse("a change to frame %d, and the view is at %d", base, v.Seq)
		}
		if cols != v.Cols || rows != v.Rows {
			return refuse("a change at %dx%d to a view of %dx%d", cols, rows, v.Cols, v.Rows)
		}
	}
	if seq <= base {
		return refuse("frame %d after %d", seq, base)
	}
	var cur Cursor
	cur.X = int(r.uv(uint64(cols-1), "cursor column"))
	cur.Y = int(r.uv(uint64(rows-1), "cursor row"))
	cur.Flags = r.u8()
	cur.Shape = r.u8()
	if cur.Flags&^cursorKnown != 0 {
		r.fail("unknown cursor flags %#x", cur.Flags)
	}
	if cur.Shape > wireShapeMax {
		r.fail("cursor shape %d", cur.Shape)
	}
	modes := uint32(r.uv(modesKnown, "modes"))
	mouse := r.u8()
	kitty := r.u8()
	if mouse&^wireMouseKnown != 0 || mouse&7 > 4 || mouse>>3 > 4 {
		r.fail("mouse %#x", mouse)
	}
	if kitty&^wireKittyKnown != 0 {
		r.fail("keyboard flags %#x", kitty)
	}
	var digest uint32
	if flags&flagDigest != 0 {
		digest = r.u32()
	}
	colours := v.Colours
	if key {
		colours = Colours{}
	}
	if flags&flagColours != 0 {
		colours = r.colours()
	}
	title, status := v.Title, v.Status
	if key {
		title, status = "", ""
	}
	if flags&flagTitle != 0 {
		title = r.text(wireTitleMax, "title")
	}
	if flags&flagStatus != 0 {
		status = r.text(wireStatusMax, "status")
	}
	styles, links := r.tables(uint64(cols) * uint64(rows))
	nops := int(r.uv(2*uint64(rows), "ops"))
	if r.err != nil {
		return r.err
	}
	lines := make([]Line, rows)
	if !key {
		copy(lines, v.Lines)
	}
	taken := make([]bool, rows)
	last := -1
	for i := 0; i < nops && r.err == nil; i++ {
		switch op := r.u8(); op {
		case opMove:
			src := int(r.uv(uint64(rows-1), "move from"))
			dst := int(r.uv(uint64(rows-1), "move to"))
			n := int(r.uv(uint64(rows), "rows moved"))
			if r.err != nil {
				break
			}
			if key {
				r.fail("a move in a key frame")
				break
			}
			if last >= 0 {
				r.fail("a move after a row")
				break
			}
			if n == 0 || src+n > rows || dst+n > rows {
				r.fail("a move of %d rows from %d to %d", n, src, dst)
				break
			}
			for k := 0; k < n; k++ {
				if taken[dst+k] {
					r.fail("row %d moved to twice", dst+k)
					break
				}
				taken[dst+k] = true
				lines[dst+k] = v.Lines[src+k]
			}
		case opRow:
			y := int(r.uv(uint64(rows-1), "row"))
			if r.err != nil {
				break
			}
			if y <= last || taken[y] {
				r.fail("row %d out of order or twice", y)
				break
			}
			last = y
			taken[y] = true
			lines[y] = r.line(0, cols, styles, links)
		case opPatch:
			y := int(r.uv(uint64(rows-1), "row"))
			x := int(r.uv(uint64(cols-1), "patch column"))
			if r.err != nil {
				break
			}
			if key {
				r.fail("a patch in a key frame")
				break
			}
			if y <= last {
				r.fail("row %d out of order or twice", y)
				break
			}
			last = y
			taken[y] = true
			p := r.line(x, cols, styles, links)
			if r.err != nil {
				break
			}
			if len(p.Runs) == 0 {
				r.fail("an empty patch")
				break
			}
			l, ok := splice(lines[y], x, p, cols)
			if !ok {
				r.fail("a patch of row %d at column %d inside a wide character", y, x)
				break
			}
			lines[y] = l
		default:
			r.fail("op %d", op)
		}
	}
	if r.err != nil {
		return r.err
	}
	if r.at != len(frame) {
		return refuse("%d bytes after the frame", len(frame)-r.at)
	}
	// Wrong until a whole frame comes: a frame without a digest says nothing either way.
	wrong := v.Wrong && !key
	*v = View{Epoch: epoch, Seq: seq, Cols: cols, Rows: rows, Cursor: cur, Modes: modes, Mouse: mouse, Kitty: kitty, Title: title, Status: status, Colours: colours, Lines: lines}
	v.Wrong = wrong || flags&flagDigest != 0 && digestOf(lines, cols) != digest
	return nil
}

func (r *frameReader) u32() uint32 {
	b := r.bytes(4)
	if r.err != nil {
		return 0
	}
	return uint32(b[0]) | uint32(b[1])<<8 | uint32(b[2])<<16 | uint32(b[3])<<24
}

func (r *frameReader) u64() uint64 {
	lo := uint64(r.u32())
	return lo | uint64(r.u32())<<32
}

func (r *frameReader) rgb() RGB {
	b := r.bytes(3)
	if r.err != nil {
		return RGB{}
	}
	return RGB{b[0], b[1], b[2]}
}

// colours reads the colours the program set.
func (r *frameReader) colours() Colours {
	var c Colours
	set := r.u8()
	if set&^7 != 0 {
		r.fail("colours %#x", set)
	}
	for i, dst := range []**RGB{&c.Fg, &c.Bg, &c.Cursor} {
		if set&(1<<i) != 0 {
			x := r.rgb()
			*dst = &x
		}
	}
	n := int(r.uv(256, "palette entries"))
	last := -1
	for i := 0; i < n && r.err == nil; i++ {
		idx := int(r.u8())
		x := r.rgb()
		if idx <= last {
			r.fail("palette entries out of order")
			break
		}
		last = idx
		if c.Palette == nil {
			c.Palette = map[byte]RGB{}
		}
		c.Palette[byte(idx)] = x
	}
	return c
}

// digestOf is what a reader's rows hash to (FNV-1a, 32 bits): for each row its flags, and for
// each cell its characters, 0x1f, its width, its style's attributes (2 bytes, little-endian),
// its three colours (a tag and three bytes each), its link and 0x1e; 0x1d after each row.
func digestOf(lines []Line, cols int) uint32 {
	h := uint32(2166136261)
	b1 := func(c byte) {
		h ^= uint32(c)
		h *= 16777619
	}
	bs := func(s string) {
		for i := 0; i < len(s); i++ {
			b1(s[i])
		}
	}
	col := func(c Color) {
		b1(c.Tag)
		b1(c.R)
		b1(c.G)
		b1(c.B)
	}
	for _, l := range lines {
		b1(l.Flags)
		for _, c := range l.Cells(cols) {
			bs(c.Text)
			b1(0x1f)
			b1(c.Wide)
			b1(byte(c.Style.Attrs))
			b1(byte(c.Style.Attrs >> 8))
			col(c.Style.Fg)
			col(c.Style.Bg)
			col(c.Style.Underl)
			bs(c.Link)
			b1(0x1e)
		}
		b1(0x1d)
	}
	return h
}

// tables reads a frame's styles and links, no more of either than there are cells: each is
// used by a cell at least, so that is the most any screen has. What is kept of them is no
// more than the frame's bytes.
func (r *frameReader) tables(cells uint64) ([]Style, []string) {
	nstyles := int(r.uv(cells, "styles"))
	styles := make([]Style, 0, min(nstyles, len(r.b)))
	for i := 0; i < nstyles && r.err == nil; i++ {
		s := Style{Attrs: uint16(r.uv(wireStyleAttrsK, "attributes"))}
		s.Fg, s.Bg, s.Underl = r.color("fg"), r.color("bg"), r.color("underline")
		styles = append(styles, s)
	}
	nlinks := int(r.uv(cells, "links"))
	links := make([]string, 0, min(nlinks, len(r.b)))
	for i := 0; i < nlinks && r.err == nil; i++ {
		l := r.text(wireLinkMax, "link")
		if l == "" && r.err == nil {
			r.fail("an empty link")
		}
		links = append(links, l)
	}
	return styles, links
}

// line reads a row's flags and runs, and checks that its cells fit the row
// from column col.
func (r *frameReader) line(col, cols int, styles []Style, links []string) Line {
	var l Line
	l.Flags = r.u8()
	if l.Flags&^rowFlagsKnown != 0 {
		r.fail("unknown row flags %#x", l.Flags)
	}
	nruns := int(r.uv(uint64(cols), "runs"))
	if nruns > 0 {
		l.Runs = make([]Run, 0, min(nruns, len(r.b)-r.at))
	}
	for i := 0; i < nruns && r.err == nil; i++ {
		si := int(r.uv(uint64(len(styles)), "style"))
		li := int(r.uv(uint64(len(links)), "link"))
		n := int(r.uv(uint64(cols-col)*wireRunTextMax, "run length"))
		text := r.bytes(n)
		if r.err != nil {
			break
		}
		if n == 0 {
			r.fail("an empty run")
			break
		}
		w, ok := runWidth(text)
		if !ok {
			r.fail("a run's cells are not well formed")
			break
		}
		if col+w > cols {
			r.fail("a row of more than %d columns", cols)
			break
		}
		col += w
		// The view outlives the frame, whose buffer its reader may use again.
		run := Run{Text: append([]byte(nil), text...)}
		if si > 0 {
			run.Style = styles[si-1]
		}
		if li > 0 {
			run.Link = links[li-1]
		}
		l.Runs = append(l.Runs, run)
	}
	return l
}

// runWidth is the columns of a run's cells, and false when they are not
// well formed.
func runWidth(b []byte) (int, bool) {
	w := 0
	// Whether the cell before holds a character more may join, and how
	// many it has joined.
	joinable, joined := false, 0
	for len(b) > 0 {
		switch b[0] {
		case cellEmpty, cellHead:
			b, w, joinable = b[1:], w+1, false
		case cellWide, cellJoin:
			mark := b[0]
			c, size := utf8.DecodeRune(b[1:])
			if (c == utf8.RuneError && size <= 1) || control(c) {
				return 0, false
			}
			b = b[1+size:]
			if mark == cellWide {
				w, joinable, joined = w+2, true, 0
				continue
			}
			if !joinable || joined == wireJoinMax {
				return 0, false
			}
			joined++
		default:
			if b[0] < cellMarkup {
				return 0, false
			}
			c, size := utf8.DecodeRune(b)
			if (c == utf8.RuneError && size <= 1) || control(c) {
				return 0, false
			}
			b, w, joinable, joined = b[size:], w+1, true, 0
		}
	}
	return w, true
}

// A tok is one cell of a line as the wire has it: where it is, how wide, and
// its bytes, a character joined to it with them.
type tok struct {
	col, w int
	style  Style
	link   string
	b      []byte
}

// toks is a line's cells, the empty ones after its last run left out.
func toks(l *Line, dst []tok) []tok {
	x := 0
	for _, run := range l.Runs {
		b := run.Text
		for len(b) > 0 {
			n, w := 1, 1
			switch b[0] {
			case cellJoin:
				_, size := utf8.DecodeRune(b[1:])
				t := &dst[len(dst)-1]
				t.b = t.b[:len(t.b)+1+size]
				b = b[1+size:]
				continue
			case cellEmpty, cellHead:
			case cellWide:
				_, size := utf8.DecodeRune(b[1:])
				n, w = 1+size, 2
			default:
				_, n = utf8.DecodeRune(b)
			}
			// The token's bytes are a slice of the run's, so that a joined
			// character extends it in place.
			dst = append(dst, tok{col: x, w: w, style: run.Style, link: run.Link, b: b[:n:len(b)]})
			b, x = b[n:], x+w
		}
	}
	return dst
}

// boundary says whether a cell of these begins at column x, or none is there.
func boundary(ts []tok, x int) bool {
	for _, t := range ts {
		if t.col < x && x < t.col+t.w {
			return false
		}
	}
	return true
}

// runsOf makes runs of cells, one a stretch of one style and link.
func runsOf(ts []tok) []Run {
	var runs []Run
	for _, t := range ts {
		if n := len(runs); n > 0 && runs[n-1].Style == t.style && runs[n-1].Link == t.link {
			runs[n-1].Text = append(runs[n-1].Text, t.b...)
			continue
		}
		runs = append(runs, Run{Style: t.style, Link: t.link, Text: append([]byte(nil), t.b...)})
	}
	return runs
}

// emptyCell is an empty unstyled cell, for the columns before a patch that
// starts past the end of a row.
var emptyCell = []byte{cellEmpty}

// splice is old with p's cells from column x, and p's flags; false when an
// end of p falls inside a wide character of old.
func splice(old Line, x int, p Line, cols int) (Line, bool) {
	ot := toks(&old, nil)
	pt := toks(&p, nil)
	end := x
	for _, t := range pt {
		end = t.col + t.w
	}
	end += x
	if !boundary(ot, x) || !boundary(ot, end) {
		return Line{}, false
	}
	var out []tok
	at := 0
	for _, t := range ot {
		if t.col < x {
			out = append(out, t)
			at = t.col + t.w
		}
	}
	for ; at < x; at++ {
		out = append(out, tok{col: at, w: 1, b: emptyCell})
	}
	for _, t := range pt {
		t.col += x
		out = append(out, t)
	}
	for _, t := range ot {
		if t.col >= end {
			out = append(out, t)
		}
	}
	return Line{Flags: p.Flags, Runs: runsOf(out)}, true
}

// Cells is a line as cols cells.
func (l Line) Cells(cols int) []Cell {
	out := make([]Cell, cols)
	x := 0
	for _, run := range l.Runs {
		b := run.Text
		// A run fits its row (Apply saw to it), and a character joined to the
		// row's last cell comes after the column past it.
		for len(b) > 0 {
			if b[0] == cellJoin {
				_, size := utf8.DecodeRune(b[1:])
				p := &out[x-1]
				if p.Wide == 2 {
					p = &out[x-2]
				}
				p.Text += string(b[1 : 1+size])
				b = b[1+size:]
				continue
			}
			c := &out[x]
			c.Style, c.Link = run.Style, run.Link
			switch b[0] {
			case cellEmpty:
				b, x = b[1:], x+1
			case cellHead:
				c.Wide = 3
				b, x = b[1:], x+1
			case cellWide:
				_, size := utf8.DecodeRune(b[1:])
				c.Text, c.Wide = string(b[1:1+size]), 1
				b = b[1+size:]
				if x+1 < cols {
					t := &out[x+1]
					t.Wide, t.Style, t.Link = 2, run.Style, run.Link
				}
				x += 2
			default:
				_, size := utf8.DecodeRune(b)
				c.Text = string(b[:size])
				b, x = b[size:], x+1
			}
		}
	}
	return out
}

// frameWriter appends a frame.
type frameWriter struct{ b []byte }

func (w *frameWriter) u8(c byte) { w.b = append(w.b, c) }
func (w *frameWriter) u32(x uint32) {
	w.b = append(w.b, byte(x), byte(x>>8), byte(x>>16), byte(x>>24))
}
func (w *frameWriter) u64(x uint64) { w.u32(uint32(x)); w.u32(uint32(x >> 32)) }

func (w *frameWriter) colours(c Colours) {
	set := byte(0)
	for i, x := range []*RGB{c.Fg, c.Bg, c.Cursor} {
		if x != nil {
			set |= 1 << i
		}
	}
	w.u8(set)
	for _, x := range []*RGB{c.Fg, c.Bg, c.Cursor} {
		if x != nil {
			w.b = append(w.b, x.R, x.G, x.B)
		}
	}
	w.uv(uint64(len(c.Palette)))
	for i := 0; i < 256; i++ {
		if x, ok := c.Palette[byte(i)]; ok {
			w.b = append(w.b, byte(i), x.R, x.G, x.B)
		}
	}
}
func (w *frameWriter) uv(x uint64) {
	for x >= 0x80 {
		w.b = append(w.b, byte(x)|0x80)
		x >>= 7
	}
	w.b = append(w.b, byte(x))
}
func (w *frameWriter) str(s string) { w.uv(uint64(len(s))); w.b = append(w.b, s...) }
func (w *frameWriter) color(c Color) {
	switch c.Tag {
	case 1:
		w.b = append(w.b, 1, c.R)
	case 2:
		w.b = append(w.b, 2, c.R, c.G, c.B)
	default:
		w.b = append(w.b, 0)
	}
}

// frameHead is what a frame says besides its rows.
type frameHead struct {
	key           bool
	epoch         uint64
	digest        *uint32
	colours       *Colours
	seq, base     uint64
	cols, rows    int
	cursor        Cursor
	modes         uint32
	mouse, kitty  byte
	title, status *string
}

// A move is n rows of the base frame from src to dst.
type move struct{ src, dst, n int }

// A sent row is a line and where it goes: the whole row, or its cells from
// column x when patch is set.
type sentRow struct {
	y     int
	line  *Line
	x     int
	patch bool
}

// encodeFrame appends a frame to dst. The rows go in ascending order.
func encodeFrame(dst []byte, h frameHead, moves []move, rows []sentRow) []byte {
	w := frameWriter{b: dst}
	flags := byte(0)
	if h.key {
		flags |= flagKey
	}
	if h.title != nil {
		flags |= flagTitle
	}
	if h.status != nil {
		flags |= flagStatus
	}
	if h.digest != nil {
		flags |= flagDigest
	}
	if h.colours != nil {
		flags |= flagColours
	}
	w.u8(rowsVersion)
	w.u8(flags)
	w.u64(h.epoch)
	w.uv(h.seq)
	w.uv(h.base)
	w.uv(uint64(h.cols))
	w.uv(uint64(h.rows))
	w.uv(uint64(h.cursor.X))
	w.uv(uint64(h.cursor.Y))
	w.u8(h.cursor.Flags)
	w.u8(h.cursor.Shape)
	w.uv(uint64(h.modes))
	w.u8(h.mouse)
	w.u8(h.kitty)
	if h.digest != nil {
		w.u32(*h.digest)
	}
	if h.colours != nil {
		w.colours(*h.colours)
	}
	if h.title != nil {
		w.str(*h.title)
	}
	if h.status != nil {
		w.str(*h.status)
	}
	lines := make([]*Line, len(rows))
	for i, r := range rows {
		lines[i] = r.line
	}
	si, li := w.tables(lines)
	w.uv(uint64(len(moves) + len(rows)))
	for _, m := range moves {
		w.u8(opMove)
		w.uv(uint64(m.src))
		w.uv(uint64(m.dst))
		w.uv(uint64(m.n))
	}
	for _, r := range rows {
		if r.patch {
			w.u8(opPatch)
			w.uv(uint64(r.y))
			w.uv(uint64(r.x))
		} else {
			w.u8(opRow)
			w.uv(uint64(r.y))
		}
		w.line(r.line, si, li)
	}
	return w.b
}

// tables writes the styles and links the lines use, in the order first used, and returns
// each one's number.
func (w *frameWriter) tables(lines []*Line) (map[Style]int, map[string]int) {
	var styles []Style
	var links []string
	si := map[Style]int{}
	li := map[string]int{}
	for _, l := range lines {
		for _, run := range l.Runs {
			if run.Style != (Style{}) {
				if _, ok := si[run.Style]; !ok {
					styles = append(styles, run.Style)
					si[run.Style] = len(styles)
				}
			}
			if run.Link != "" {
				if _, ok := li[run.Link]; !ok {
					links = append(links, run.Link)
					li[run.Link] = len(links)
				}
			}
		}
	}
	w.uv(uint64(len(styles)))
	for _, s := range styles {
		w.uv(uint64(s.Attrs))
		w.color(s.Fg)
		w.color(s.Bg)
		w.color(s.Underl)
	}
	w.uv(uint64(len(links)))
	for _, l := range links {
		w.str(l)
	}
	return si, li
}

// line writes a line's flags and runs.
func (w *frameWriter) line(l *Line, si map[Style]int, li map[string]int) {
	w.u8(l.Flags)
	w.uv(uint64(len(l.Runs)))
	for _, run := range l.Runs {
		w.uv(uint64(si[run.Style]))
		w.uv(uint64(li[run.Link]))
		w.uv(uint64(len(run.Text)))
		w.b = append(w.b, run.Text...)
	}
}

// FrameHead reads what a frame says of itself before its rows: its screen's epoch, its number, the frame it
// changes (0 for a key frame), and the screen's size. False when the bytes do not begin a
// frame of this version.
func FrameHead(frame []byte) (epoch, seq, base uint64, cols, rows int, ok bool) {
	r := &frameReader{b: frame}
	if r.u8() != rowsVersion {
		return 0, 0, 0, 0, 0, false
	}
	r.u8()
	epoch = r.u64()
	seq = r.uv(1<<35-1, "seq")
	base = r.uv(1<<35-1, "base")
	cols = int(r.uv(wireSideMax, "cols"))
	rows = int(r.uv(wireSideMax, "rows"))
	return epoch, seq, base, cols, rows, r.err == nil && cols > 0 && rows > 0 && seq > 0
}
