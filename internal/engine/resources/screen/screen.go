// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package screen keeps a terminal's screen and scrollback while no browser
// is looking, in libghostty-vt (its published wasm build, run in pure Go),
// and gives it back as VT text for the frame's xterm.js to redraw.
//
// A Screen takes the program's output with Write and returns what of it is
// handed on to readers: everything but clipboard strings (OSC 52), which
// are reported as an effect and never reach a reader, live or in a
// snapshot. Snapshot is the terminal as it stood at the offset Write last
// reported, a place between sequences and characters; a reader that takes
// the snapshot and then the bytes handed on after that offset sees what a
// reader of all of them sees.
//
// Nothing here is selected by a command yet.
package screen

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
)

// Limits bound what screens hold. A zero member is its default.
type Limits struct {
	// Terminal is the most one screen holds, 16 MiB: its instance of the
	// module cannot grow past it, and its scrollback is cut before it would.
	Terminal uint64
	// Machine is the most all screens of a Pool hold together, 512 MiB.
	// Past it the scrollback of the screens written to longest ago is cut,
	// half at a time; a new screen that would not fit is refused.
	Machine uint64
}

const (
	defaultTerminal = 16 << 20
	defaultMachine  = 512 << 20
	// The least a screen is given: under it the module has no room for a
	// screen of any size.
	leastTerminal = 4 << 20

	// The rows the frame's xterm.js keeps above the screen
	// (internal/control/web/term.js). The saved cursor's row is worked out
	// as that terminal would have it, which depends on this.
	frameScrollback = 5000

	// Bytes of a sequence that has not ended which are kept from the
	// library, so that it stands exactly where the reported offset says.
	// A longer one is a string whose text changes nothing until it ends.
	tailMax = 256 << 10
	// No string the library buffers may be longer.
	strMax = 1 << 20
	// What of a terminal's limit is left for what is held beside the
	// module's memory: the bytes kept from the library, a clipboard
	// string's text, the answers not yet taken.
	besideMax = 1 << 20
	// What a cell of the screen is reckoned to cost, both screens together
	// and with room for its styles.
	cellBytes = 40
	// Clipboard writes kept until Effects is called; then the oldest go.
	copiesMax = 4
)

var (
	// ErrFull is returned for a screen that the machine's limit has no room for.
	ErrFull = errors.New("screen: the machine's limit for terminals is reached")
	// ErrSize is returned for a size whose screen alone would not fit a terminal's limit.
	ErrSize = errors.New("screen: too large a terminal for its memory limit")
	// ErrRestarted is in a Screen's Fault after the library failed.
	ErrRestarted = errors.New("screen: the emulator failed and the terminal's screen was begun again empty")
	// ErrEnded is in a Screen's Fault when it can hand on no more.
	ErrEnded = errors.New("screen: the terminal cannot go on")
	// ErrClosed is returned by a closed Pool or Screen.
	ErrClosed = errors.New("screen: closed")
)

// Pool is every Screen of a process: one compiled module, compiled when the
// first screen is made, and the limits.
type Pool struct {
	lim  Limits
	wasm []byte

	once sync.Once
	eng  *engine
	err  error

	mu      sync.Mutex
	screens map[*Screen]struct{}
	closed  bool
	clock   atomic.Uint64
	// What a new screen's instance holds before anything is written to it.
	fresh atomic.Uint64
}

// NewPool makes no instance and compiles nothing.
func NewPool(lim Limits) *Pool { return newPool(lim, vtWasm) }

func newPool(lim Limits, wasm []byte) *Pool {
	if lim.Terminal == 0 {
		lim.Terminal = defaultTerminal
	}
	if lim.Machine == 0 {
		lim.Machine = defaultMachine
	}
	lim.Terminal = max(lim.Terminal, leastTerminal) / pageSize * pageSize
	p := &Pool{lim: lim, wasm: wasm, screens: map[*Screen]struct{}{}}
	p.fresh.Store(1 << 20)
	return p
}

func (p *Pool) engine() (*engine, error) {
	p.once.Do(func() { p.eng, p.err = newEngine(p.wasm, p.lim.Terminal-besideMax) })
	return p.eng, p.err
}

// Memory is what every screen of the pool holds, in bytes.
func (p *Pool) Memory() uint64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	var n uint64
	for s := range p.screens {
		n += s.used.Load()
	}
	return n
}

// Close closes every screen and the module.
func (p *Pool) Close() {
	p.mu.Lock()
	all := make([]*Screen, 0, len(p.screens))
	for s := range p.screens {
		all = append(all, s)
	}
	p.closed = true
	p.mu.Unlock()
	for _, s := range all {
		s.Close()
	}
	p.once.Do(func() { p.err = ErrClosed })
	if p.eng != nil {
		p.eng.close()
	}
}

// budget is the scrollback, in bytes, a screen of this size may keep:
// what the terminal's limit leaves after the screens themselves and the
// module's own needs.
func (p *Pool) budget(cols, rows int) (uint32, error) {
	fixed := uint64(cols)*uint64(rows)*cellBytes + p.lim.Terminal/4
	if fixed > p.lim.Terminal {
		return 0, ErrSize
	}
	return uint32(p.lim.Terminal - fixed), nil
}

// New makes a terminal of the given size.
func (p *Pool) New(cols, rows uint16) (*Screen, error) {
	budget, err := p.budget(int(cols), int(rows))
	if err != nil {
		return nil, err
	}
	eng, err := p.engine()
	if err != nil {
		return nil, err
	}
	if p.Memory()+p.fresh.Load() > p.high() {
		p.fit(nil, p.fresh.Load())
		if p.Memory()+p.fresh.Load() > p.high() {
			return nil, ErrFull
		}
	}
	s := &Screen{p: p, cols: int(cols), rows: int(rows)}
	s.st.init()
	if err := s.start(eng, budget); err != nil {
		return nil, err
	}
	p.fresh.Store(s.m.memBytes())
	s.account()
	s.last.Store(p.clock.Add(1))
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		s.m.close()
		return nil, ErrClosed
	}
	p.screens[s] = struct{}{}
	return s, nil
}

// high is where cutting begins, a sixteenth under the machine's limit: the
// screens being written to go on growing while others are cut.
func (p *Pool) high() uint64 { return p.lim.Machine - p.lim.Machine/16 }

// fit cuts scrollback until the pool, with room more to come, is under the
// machine's limit by an eighth: the screens written to longest ago first,
// the one being written to last. cur's lock is held by the caller; a screen
// that is busy is passed over.
func (p *Pool) fit(cur *Screen, room uint64) {
	p.mu.Lock()
	list := make([]*Screen, 0, len(p.screens))
	for s := range p.screens {
		if s != cur {
			list = append(list, s)
		}
	}
	p.mu.Unlock()
	slices.SortFunc(list, func(a, b *Screen) int {
		if a.last.Load() < b.last.Load() {
			return -1
		}
		return 1
	})
	if cur != nil {
		list = append(list, cur)
	}
	want := p.lim.Machine - p.lim.Machine/8
	for p.Memory()+room > want {
		cut := false
		for _, s := range list {
			if p.Memory()+room <= want {
				return
			}
			if s != cur && !s.mu.TryLock() {
				continue
			}
			if s.shrink() {
				cut = true
			}
			if s != cur {
				s.mu.Unlock()
			}
		}
		if !cut {
			return
		}
	}
}

// Effects is what a program's output asked of the terminal beyond drawing.
type Effects struct {
	// Answers to the program's queries, to be written to it as if typed.
	// They carry numbers and fixed letters alone, never text the program
	// chose: device attributes, status and cursor position, a mode's or a
	// setting's value, the terminal's name, a colour.
	Reply []byte
	// Each text the program asked to put on the clipboard. A request to
	// read the clipboard is never an effect, and is never answered.
	Clipboard [][]byte
	// Set when the title changed; it may point at an empty string.
	Title *string
	// Set when the program's reported state changed: idle, working,
	// blocked, done or error, or empty when it took its report back.
	Status *string
}

// A savedCursor is what DECSC saved on one of the two screens, as the
// frame's xterm.js holds it.
type savedCursor struct {
	set bool
	x   int
	// The row, counted from the top of what xterm.js keeps of the
	// scrollback: it scrolls away with the text.
	row int
	// The pen and character sets, as VT text.
	pen []byte
	// The terminal was resized while the other screen was showing, and the
	// row is from before.
	stale bool
}

// Screen is one terminal. Its methods may be called from any goroutine, one
// at a time each; Write does not return before the library has taken the
// bytes, which is what slows a caller down under a flood.
type Screen struct {
	p  *Pool
	mu sync.Mutex
	m  *machine
	t  *term

	cols, rows int
	budget     uint32
	st         stream
	// Bytes handed on and given to the library, and the offset reported.
	off, ground uint64
	saved       [2]savedCursor
	// The primary screen's scroll region while the alternate one is
	// showing, as VT text. xterm.js keeps a region for each screen; the
	// library keeps one, which is then the alternate screen's.
	region   []byte
	title    string
	titleSet bool
	closed   bool
	// A cut gave nothing back, and nothing was written since.
	spent bool
	fault error
	dead  bool

	used   atomic.Uint64
	last   atomic.Uint64
	faults atomic.Uint64
}

func (s *Screen) start(eng *engine, budget uint32) (err error) {
	m, err := eng.machine()
	if err != nil {
		return err
	}
	defer func() {
		if r := recover(); r != nil {
			m.close()
			err = fmt.Errorf("screen: %v", r)
		}
	}()
	t := m.newTerm(s.cols, s.rows)
	t.configure(budget, true)
	s.m, s.t, s.budget = m, t, budget
	return nil
}

// guard runs fn, which calls into the module. Should the module trap, the
// terminal's contents are lost and it goes on empty: the bytes handed on do
// not depend on the library, so no reader loses any.
func (s *Screen) guard(fn func()) {
	if s.t == nil {
		return
	}
	defer func() {
		if r := recover(); r != nil {
			s.faults.Add(1)
			s.fault = fmt.Errorf("%w: %v", ErrRestarted, r)
			// The instance is never used again: whatever state the
			// failure left in its memory goes with it. The compiled
			// module is code alone and is shared untouched.
			s.m.close()
			s.m, s.t = nil, nil
			s.saved, s.region = [2]savedCursor{}, s.region[:0]
			s.title, s.titleSet = "", s.title != ""
			s.skip()
			if eng, err := s.p.engine(); err == nil {
				_ = s.start(eng, s.budget)
			}
		}
	}()
	fn()
}

// rescue keeps a failure of this package's own code from leaving it: the
// terminal ends, and no other is touched. It hands on nothing more, because
// what it would hand on could no longer be read for clipboard strings.
//
// r is what recover gave the deferred function that calls this.
func (s *Screen) rescue(r any) bool {
	if r == nil {
		return false
	}
	s.faults.Add(1)
	s.fault = fmt.Errorf("%w: %v", ErrEnded, r)
	s.dead = true
	if s.m != nil {
		s.m.close()
		s.m, s.t = nil, nil
	}
	s.st.out = nil
	return true
}

// Fault is nil while nothing has failed. After a failure of the library it
// wraps ErrRestarted: the terminal goes on, its screen and scrollback begun
// again empty, and every byte is still handed on. After a failure of the
// package itself it wraps ErrEnded: Write hands on nothing more, and the
// terminal is to be closed. A failure is one terminal's alone.
func (s *Screen) Fault() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.fault
}

// skip counts what the library was still to be given as given, when there
// is no library to give it to.
func (s *Screen) skip() {
	st := &s.st
	if st.ground >= 0 {
		s.ground = s.off + uint64(st.ground)
	}
	at := st.ground == len(st.lib)
	s.off += uint64(len(st.lib))
	st.lib, st.marks, st.seqAt, st.ground = st.lib[:0], st.marks[:0], 0, -1
	if at {
		st.ground = 0
	}
}

// Faults counts the times the library failed and the terminal was begun
// again empty.
func (s *Screen) Faults() uint64 { return s.faults.Load() }

func (s *Screen) account() {
	var n uint64
	if s.m != nil {
		n = s.m.memBytes()
	}
	n += uint64(cap(s.st.out) + cap(s.st.lib) + cap(s.st.osc.text) + cap(s.st.osc.held))
	for _, c := range s.st.copies {
		n += uint64(cap(c))
	}
	s.used.Store(n)
}

// Memory is what the screen and its scrollback hold, in bytes: the module
// instance's whole memory and the buffers beside it.
func (s *Screen) Memory() uint64 { return s.used.Load() }

// Write takes the program's output, in order. out is what of it is handed
// on to readers, valid until the next Write; it can be shorter than p, by
// clipboard strings and by the few bytes of a character or of a string's
// first bytes that are kept until the next Write shows what they are.
//
// ground is an offset in all the bytes ever handed on: the last place
// where both the frame's parser and the library stood between sequences and
// characters. Snapshot is the terminal at that offset.
func (s *Screen) Write(p []byte) (out []byte, ground uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.st.out = s.st.out[:0]
	if s.closed || s.dead {
		return nil, s.ground
	}
	defer func() {
		if s.rescue(recover()) {
			out, ground = nil, s.ground
		}
	}()
	s.spent = false
	s.st.feed(p)
	if s.t == nil {
		s.skip()
	} else {
		s.guard(s.flush)
	}
	if n := len(s.st.copies); n > copiesMax {
		s.st.copies = append(s.st.copies[:0], s.st.copies[n-copiesMax:]...)
	}
	s.last.Store(s.p.clock.Add(1))
	s.account()
	if s.p.Memory() > s.p.high() {
		s.p.fit(s, 0)
	}
	return s.st.out, s.ground
}

// flush gives the library what has been read up to the last place between
// sequences, and looks at it wherever the stream marked.
func (s *Screen) flush() {
	st := &s.st
	upto, whole := st.ground, true
	if len(st.lib)-max(upto, 0) > tailMax {
		upto, whole = len(st.lib), false
	}
	if upto <= 0 {
		return
	}
	fed := 0
	for _, mk := range st.marks {
		at := min(max(mk.at, fed), upto)
		s.t.write(st.lib[fed:at])
		fed = at
		s.event(mk.kind)
	}
	st.marks = st.marks[:0]
	s.t.write(st.lib[fed:upto])
	st.lib = st.lib[:copy(st.lib, st.lib[upto:])]
	st.seqAt = max(st.seqAt-upto, 0)
	s.off += uint64(upto)
	// Only once the library has the string that set it.
	if st.titleAt -= upto; st.titleSet && st.titleAt <= 0 {
		st.titleSet = false
		if title := cleanTitle(s.t.title()); title != s.title {
			s.title, s.titleSet = title, true
		}
	}
	if !whole {
		st.ground = -1
		return
	}
	st.ground = 0
	// The two parsers differ on input no program sends by accident. Where
	// the frame's stands between sequences and the library's does not, CAN
	// ends what the library was in.
	if !s.t.ground() {
		s.t.write([]byte{can})
	}
	if s.t.ground() {
		s.ground = s.off
	}
}

// base is the row xterm.js counts the screen's first row as, when the
// library keeps rows rows above it: the frame keeps no more than its own
// scrollback.
func base(rows int) int { return min(rows, frameScrollback) }

func (s *Screen) event(kind markKind) {
	i := 0
	if s.t.alternate() {
		i = 1
	}
	r := &s.saved[i]
	switch kind {
	case markSave:
		x, y := s.t.cursor()
		r.set, r.stale, r.x, r.row = true, false, x, y+base(s.t.scrollbackRows())
		r.pen = s.t.state(0, extraStyle|extraCharsets, r.pen[:0])
	case markRestore:
		// The cursor is now where the library had it saved, which after
		// a resize is the best account of where xterm.js has it.
		if r.set && r.stale {
			x, y := s.t.cursor()
			r.stale, r.x, r.row = false, x, y+base(s.t.scrollbackRows())
		}
	case markEnter:
		if i == 0 {
			s.region = s.t.state(0, extraRegion, s.region[:0])
		}
	case markSoftReset:
		// xterm.js saves the home position with a plain pen.
		*r = savedCursor{set: true, row: base(s.t.scrollbackRows()), pen: r.pen[:0]}
		// And it puts back every mode it keeps, where the library, as
		// DEC's terminals did, leaves some as they are.
		for _, m := range []uint16{modeCursorKeys, modeReverseWrap, modeFocusReports, modeBracketedPaste, modeSynchronized} {
			s.t.setMode(m, false)
		}
		s.t.setMode(modeWraparound, true)
	case markReset:
		s.saved = [2]savedCursor{}
		s.region = s.region[:0]
	}
}

// Resize changes the terminal's size.
func (s *Screen) Resize(cols, rows uint16) (err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrClosed
	}
	if s.dead {
		return s.fault
	}
	defer func() {
		if s.rescue(recover()) {
			err = s.fault
		}
	}()
	budget, err := s.p.budget(int(cols), int(rows))
	if err != nil {
		return err
	}
	s.guard(func() {
		if budget < s.budget {
			s.t.setScrollback(budget)
		}
		active := 0
		if s.t.alternate() {
			active = 1
		}
		_, y0 := s.t.cursor()
		g0 := base(s.t.scrollbackRows())
		s.t.resize(int(cols), int(rows))
		// xterm.js puts both screens' regions back to the whole screen.
		s.region = s.region[:0]
		_, y1 := s.t.cursor()
		g1 := base(s.t.scrollbackRows())
		for i := range s.saved {
			r := &s.saved[i]
			if !r.set {
				continue
			}
			r.x = min(r.x, int(cols)-1)
			if i != active {
				r.stale = true
				continue
			}
			// xterm.js moves the saved row with the rows the resize
			// pushes into the scrollback or pulls back, as the cursor
			// moves.
			r.row = g1 + min(max(r.row-g0+y1-y0, 0), int(rows)-1)
		}
		s.t.setScrollback(budget)
	})
	s.cols, s.rows, s.budget = int(cols), int(rows), budget
	s.account()
	return nil
}

// Effects returns what the output asked for since the last call, and
// forgets it.
func (s *Screen) Effects() Effects {
	s.mu.Lock()
	defer s.mu.Unlock()
	var e Effects
	if s.m != nil && len(s.m.reply) > 0 {
		e.Reply = slices.Clone(s.m.reply)
		s.m.reply = s.m.reply[:0]
	}
	if len(s.st.copies) > 0 {
		e.Clipboard, s.st.copies = s.st.copies, nil
	}
	if s.titleSet {
		s.titleSet = false
		title := s.title
		e.Title = &title
	}
	if s.st.statusSet {
		s.st.statusSet = false
		state := s.st.state
		e.Status = &state
	}
	return e
}

// Close frees the terminal.
func (s *Screen) Close() {
	s.mu.Lock()
	if !s.closed {
		s.closed = true
		if s.m != nil {
			s.m.close()
			s.m, s.t = nil, nil
		}
		s.st = stream{}
		s.used.Store(0)
	}
	s.mu.Unlock()
	s.p.mu.Lock()
	delete(s.p.screens, s)
	s.p.mu.Unlock()
}

// shrink drops the older half of the scrollback and reports whether
// anything was given back.
func (s *Screen) shrink() (cut bool) {
	if s.closed || s.t == nil || s.spent {
		return false
	}
	before := s.used.Load()
	s.guard(func() {
		if s.t.scrollbackRows() == 0 && s.m.memBytes() <= s.p.fresh.Load()+s.p.lim.Terminal/8 {
			return
		}
		s.t.setScrollback(uint32(s.t.scrollbackBytes() / 2))
		s.rebuild()
	})
	s.account()
	// The library drops whole pages of rows; a terminal down to its last
	// has no more to give until it is written to again.
	s.spent = s.used.Load() >= before
	return !s.spent
}

// rebuild moves the terminal to a new instance of the module, which is the
// only way an instance's memory goes back to the system: a wasm memory
// grows and never shrinks.
func (s *Screen) rebuild() {
	eng, err := s.p.engine()
	if err != nil {
		return
	}
	m, err := eng.machine()
	if err != nil {
		return
	}
	t, ok := s.t.copyTo(m)
	if !ok {
		m.close()
		return
	}
	t.configure(s.budget, true)
	// Answers the old instance still held go with the terminal.
	m.reply = append(m.reply, s.m.reply...)
	s.m.close()
	s.m, s.t = m, t
}

// cleanTitle is a title without the control characters, which would end the
// string that carries it and leave the rest as text.
func cleanTitle(title string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
			return -1
		}
		return r
	}, strings.ToValidUTF8(title, ""))
}
