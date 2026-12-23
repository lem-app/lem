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
	"bytes"
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/engine/resources/internal/vtparse"
)

// Limits bound what screens hold. A zero member is its default.
type Limits struct {
	// Terminal is the most one screen holds, 16 MiB: its instance of the
	// module grows past it only for the length of a copy or a resize, by up
	// to half of it more, and is moved back under it before the call
	// returns; its scrollback is cut before it would.
	Terminal uint64
	// Machine is the most all screens of a Pool hold together, 512 MiB:
	// every instance's memory, a terminal's own or a copy's made for a
	// moment, and a fixed megabyte a terminal for what it holds beside its
	// instance. Near it the scrollback of the screens written to longest
	// ago is cut, half at a time; at it no instance's memory grows, a new
	// screen is refused, and so is a resize to a larger one.
	Machine uint64
}

const (
	defaultTerminal = 16 << 20
	defaultMachine  = 512 << 20
	// The least a screen is given: under it the module has no room for a
	// screen of any size.
	leastTerminal = 4 << 20

	// What an instance is reckoned to hold before it has a screen, with
	// room to spare.
	leastBase = 2 << 20

	// The rows the frame's xterm.js keeps above the screen
	// (internal/control/web/term.js). The saved cursor's row is worked out
	// as that terminal would have it, which depends on this.
	frameScrollback = 5000

	// Bytes kept from the library because no place to cut at has come
	// since them, so that it stands exactly where the reported offset says:
	// a sequence that has not ended, or text with no end of a character in
	// it that is known whole. Past this a place is made (stream.force).
	tailMax = 256 << 10
	// A longer title is cut: it is kept beside the instance, and written
	// at the head of every snapshot.
	titleMax = 4096
	// Snapshots composed at once in a pool; a further one waits. Each holds
	// its text, and a copy of the terminal when the alternate screen shows.
	composeMax = 2
	// Terminals copied from one instance to another at once in a pool; a
	// further copy waits. A copy passes through the collector's memory, a
	// few megabytes of it for a full terminal, and a window that is resized
	// resizes every terminal in it at the same moment.
	copyTurns = 4
	// A terminal whose library fails more often than this within
	// restartWindow rests: its screen is not kept for a while (rest).
	restartsMax   = 3
	restartWindow = time.Minute
	// The longest a terminal rests.
	restMax = 5 * time.Minute
	// How long whoever opens a terminal, or makes one larger, waits in all for others that
	// have to give room and are busy: for them to be free, and for the turn to copy that
	// cutting one takes. A piece of output, a snapshot or a copy keeps a terminal busy for
	// some tens of milliseconds. A cut that has its turn is finished, whatever the time.
	//
	// Past a second whoever opens a terminal is better told than kept waiting. A terminal that
	// is made larger can be asked for nothing else meanwhile, and whoever attaches to it may
	// come behind two such waits: the engine takes a terminal for gone that shows nothing in
	// two seconds. Refused, it has the size it had, and may be asked again.
	openWait   = time.Second
	resizeWait = 250 * time.Millisecond
	// A side of a screen is at most this many cells.
	sideMax = 1000
	// No string the library buffers may be longer.
	strMax = 1 << 20
	// What of a terminal's limit is left for what is held beside the
	// module's memory: the bytes kept from the library, a clipboard
	// string's text, the answers not yet taken.
	besideMax = 1 << 20
	// What a cell of the screen is reckoned to cost, both screens together
	// and with room for its styles.
	cellBytes = 40
	// Clipboard writes kept until Effects is called; then those after the first go, oldest first.
	copiesMax = 4
)

var (
	// ErrFull is returned for a screen that the machine's limit has no room for.
	ErrFull = errors.New("screen: the machine's limit for terminals is reached")
	// ErrSize is returned for a size no screen has: a side of no cells or
	// of more than 1000, or a screen that alone would not fit a terminal's limit.
	ErrSize = errors.New("screen: no size for a terminal within its memory limit")
	// ErrRestarted is in a Screen's Fault after the library failed.
	ErrRestarted = errors.New("screen: the emulator failed and the terminal's screen was begun again empty")
	// ErrEnded is in a Screen's Fault when it can hand on no more: this
	// package's own code failed, or the library failed again and again, or
	// could not be begun again.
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
	// Held, shared, while a terminal is made, and alone while the module is
	// closed: the runtime is not closed under an instance that no screen's
	// lock yet answers for.
	making sync.RWMutex
	clock  atomic.Uint64
	// Bytes counted against the machine's limit.
	held atomic.Int64
	// Terminals whose instance holds more than its share (settleOthers).
	over atomic.Int64
	// What an instance holds before it has a screen.
	base atomic.Uint64
	// One slot a snapshot being composed.
	composing chan struct{}
	// One slot a terminal being copied.
	copying chan struct{}
	now     func() time.Time
	// For the tests: called with a terminal at the named place, to fail there.
	planted func(where string, t *term)
	// Guards planted: a test plants while terminals' own goroutines run.
	planting sync.RWMutex
}

// take counts n more bytes against the machine's limit, unless that would
// pass it.
func (p *Pool) take(n uint64) bool {
	for {
		h := p.held.Load()
		if uint64(h)+n > p.lim.Machine {
			return false
		}
		if p.held.CompareAndSwap(h, h+int64(n)) {
			return true
		}
	}
}

func (p *Pool) give(n uint64) { p.held.Add(-int64(n)) }

func (p *Pool) plant(where string, t *term) {
	p.planting.RLock()
	planted := p.planted
	p.planting.RUnlock()
	if planted != nil {
		planted(where, t)
	}
}

func cells(cols, rows int) uint64 { return uint64(cols) * uint64(rows) * cellBytes }

// estimate is what a new terminal of this size is reckoned to hold.
func (p *Pool) estimate(cols, rows int) uint64 {
	return p.base.Load() + cells(cols, rows) + besideMax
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
	p := &Pool{lim: lim, wasm: wasm, screens: map[*Screen]struct{}{}, composing: make(chan struct{}, composeMax), copying: make(chan struct{}, copyTurns), now: time.Now}
	p.base.Store(3 << 19)
	return p
}

func (p *Pool) engine() (*engine, error) {
	p.once.Do(func() {
		p.eng, p.err = newEngine(p, p.wasm, p.own()+p.lim.Terminal/2)
		if p.eng != nil {
			p.eng.share = p.own()
		}
	})
	return p.eng, p.err
}

// Warm compiles the module, which takes most of a second, ahead of the first screen. What
// fails here fails again for that screen, which says so.
func (p *Pool) Warm() { _, _ = p.engine() }

// own is the most a terminal's instance holds: the terminal's limit less
// what is kept beside it. While the library writes a terminal out to be
// copied, its instance may grow to half the limit more, counted against the
// machine's limit as any instance's memory is; settle brings it back.
func (p *Pool) own() uint64 { return p.lim.Terminal - besideMax }

// Memory is what the pool holds of the machine's limit, in bytes.
func (p *Pool) Memory() uint64 { return uint64(max(p.held.Load(), 0)) }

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
	p.making.Lock()
	defer p.making.Unlock()
	p.once.Do(func() { p.err = ErrClosed })
	if p.eng != nil {
		p.eng.close()
	}
}

func (p *Pool) isClosed() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.closed
}

// budget is the scrollback, in bytes, a screen of this size may keep:
// what the terminal's limit leaves after the screens themselves and the
// module's own needs.
func (p *Pool) budget(cols, rows int) (uint32, error) {
	if cols < 1 || rows < 1 || cols > sideMax || rows > sideMax {
		return 0, ErrSize
	}
	// A quarter of the limit, and never less than what an instance holds
	// before it has a screen and what is kept beside it: a terminal that
	// filled its instance to the last page could not be copied into
	// another, which is how it is cut and how it is resized.
	fixed := cells(cols, rows) + max(p.lim.Terminal/4, besideMax+leastBase)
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
	p.making.RLock()
	defer p.making.RUnlock()
	if p.isClosed() {
		return nil, ErrClosed
	}
	eng, err := p.engine()
	if err != nil {
		return nil, err
	}
	need := p.estimate(int(cols), int(rows))
	if err := p.withRoom(openWait, func(over <-chan struct{}) ([]*Screen, error) {
		if p.Memory()+need <= p.high() {
			return nil, nil
		}
		busy := p.fitBefore(nil, need, over)
		if p.Memory()+need > p.high() {
			return busy, ErrFull
		}
		return nil, nil
	}); err != nil {
		return nil, err
	}
	if !p.take(besideMax) {
		return nil, ErrFull
	}
	s := &Screen{p: p, cols: int(cols), rows: int(rows)}
	s.st.init()
	if err := s.start(eng, budget); err != nil {
		p.give(besideMax)
		if p.Memory()+need > p.lim.Machine {
			// Others grew in the meantime, and its instance got no memory.
			return nil, ErrFull
		}
		return nil, err
	}
	if mem, c := s.m.memBytes(), cells(int(cols), int(rows)); mem > c {
		p.base.Store(min(mem-c, leastTerminal))
	}
	s.account()
	s.last.Store(p.clock.Add(1))
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		s.m.close()
		p.give(besideMax)
		return nil, ErrClosed
	}
	p.screens[s] = struct{}{}
	return s, nil
}

// high is where cutting begins: a sixteenth under the machine's limit, and
// at least a terminal's own limit under it. The screens being written to go
// on growing while others are cut, and a cut needs room itself, for the
// instance the terminal is moved to.
func (p *Pool) high() uint64 { return p.lim.Machine - max(p.lim.Machine/16, p.lim.Terminal) }

// fit cuts scrollback until the pool, with room more to come, is a sixteenth
// of the machine's limit under where cutting begins: the screens written to
// longest ago first,
// the one being written to last. cur's lock is held by the caller; a screen
// that is busy is passed over.
func (p *Pool) fit(cur *Screen, room uint64) { p.fitBefore(cur, room, nil) }

// fitBefore is fit for a caller that waits for turns to copy until over is
// closed. When no more can be cut, busy is those passed over in the last
// round: they may have had room to give.
func (p *Pool) fitBefore(cur *Screen, room uint64, over <-chan struct{}) (busy []*Screen) {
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
	want := p.high() - p.lim.Machine/16
	for p.Memory()+room > want {
		cut := false
		busy = nil
		for _, s := range list {
			if p.Memory()+room <= want {
				return nil
			}
			switch {
			case s == cur:
				cut = s.shrinkBefore(over) || cut
			case s.mu.TryLock():
				cut = p.shrunk(s, over) || cut
			default:
				busy = append(busy, s)
			}
		}
		if !cut {
			return busy
		}
	}
	return nil
}

// shrunk cuts the scrollback of another terminal once (shrinkBefore). Its
// lock is held by the caller and is given back however the cut ends, and a
// failure in it is that terminal's: it ends there, and neither holds its lock
// for good nor ends the terminal that asked for room.
func (p *Pool) shrunk(s *Screen, over <-chan struct{}) bool {
	defer s.mu.Unlock()
	defer func() { s.rescue(recover()) }()
	return s.shrinkBefore(over)
}

// withRoom is do, which gives ErrFull and the terminals it passed over
// because they were busy, done again each time one of them has given room,
// for wait at most. over is closed when that time is.
//
// No terminal's lock is held by the caller, nor by do once it has returned:
// two terminals that each wait for the other's would wait for good.
func (p *Pool) withRoom(wait time.Duration, do func(over <-chan struct{}) (busy []*Screen, err error)) error {
	busy, err := do(nil)
	if !errors.Is(err, ErrFull) || len(busy) == 0 {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	for more := true; more && errors.Is(err, ErrFull) && len(busy) > 0; {
		more = p.cutWhenFree(busy, ctx.Done()) && ctx.Err() == nil
		// Also when none gave room: others may have meanwhile, or have ended.
		busy, err = do(ctx.Done())
	}
	if errors.Is(err, ErrFull) && p.isClosed() {
		return ErrClosed
	}
	return err
}

// cutWhenFree cuts the first of these terminals that gives room, each as soon
// as it is no longer busy. It reports false when every one was asked and gave
// none, or over is closed.
func (p *Pool) cutWhenFree(busy []*Screen, over <-chan struct{}) bool {
	for len(busy) > 0 {
		s := p.firstFree(busy, over)
		if s == nil {
			return false
		}
		if p.shrunk(s, over) {
			return true
		}
		busy = slices.DeleteFunc(busy, func(b *Screen) bool { return b == s })
	}
	return false
}

// firstFree gives the first of these terminals that is no longer busy, with
// its lock, or nil when over is closed first. It holds no other's lock once
// it has one: cutting that one can take as long as its turn to copy.
//
// The locks are waited for, not tried: a terminal under a flood of output is
// free for an instant between two writes, which a try would seldom meet.
func (p *Pool) firstFree(busy []*Screen, over <-chan struct{}) *Screen {
	p.plant("busy", nil)
	first, done := make(chan *Screen), make(chan struct{})
	defer close(done)
	for _, s := range busy {
		go func() {
			s.mu.Lock()
			select {
			case first <- s:
			case <-done:
				s.mu.Unlock()
			}
		}()
	}
	select {
	case s := <-first:
		return s
	case <-over:
		return nil
	}
}

// Effects is what a program's output asked of the terminal beyond drawing.
type Effects struct {
	// Answers to the program's queries, to be written to it as if typed.
	// They carry numbers and fixed letters alone, never text the program
	// chose: device attributes, status and cursor position, a mode's or a
	// setting's value, the terminal's name, a colour.
	Reply []byte
	// Each text the program asked to put on the clipboard; an empty one is a
	// write too long to take, of which only the fact is passed on. A request
	// to read the clipboard is never an effect, and is never answered.
	Clipboard [][]byte
	// Set when the title changed; it may point at an empty string.
	Title *string
	// Set when the program's reported state changed: idle, working,
	// blocked, done or error, or empty when it took its report back.
	Status *string
	// The bells the program rang.
	Bells int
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
	// showing, as VT text; none when it is the whole screen. xterm.js keeps
	// a region for each screen, and gives the alternate one the whole
	// screen each time it is entered; the library keeps one for both. So
	// the library's is made the alternate screen's on the way in and the
	// primary screen's again on the way out.
	region []byte
	// Before a sequence that may switch screens: which screen showed, and
	// its region.
	wasAlt    bool
	regionWas []byte
	title     string
	titleSet  bool
	closed    bool
	// A cut gave nothing back, and nothing was written since.
	spent bool
	// A cut waits for its turn to copy until this is closed (shrinkBefore).
	over <-chan struct{}
	// Bytes written since output last moved the terminal (compact).
	written uint64
	// Times output moved the terminal.
	compactions uint64
	// The scrollback, in bytes, the terminal keeps at most whatever its
	// size; none when zero (limit).
	lower uint32
	// The library keeps no more scrollback than it had while the pool has
	// no room (roomFor).
	capped bool
	// The stream's count of links when the screen was last begun (linked).
	linksAt uint64
	// A move is made for output (moveFor).
	forOutput bool
	// Tries to bring the instance back under its share that failed in a
	// row, and when the next may be made.
	settleFails uint
	settleAt    time.Time
	settlePool  uint64
	fault       error
	dead        bool
	// When the library last failed, the latest last.
	recent []time.Time
	// The colours of the window in use, the library's defaults; nil when none was given.
	colours *PageColours
	// The screen is not kept until restUntil (rest), after rests in a row.
	resting   bool
	restUntil time.Time
	rests     uint
	// The row stream, from when a reader first asks for a frame.
	frames atomic.Pointer[rowState]
	// Characters given to the library for a frame before the stream would
	// have, and where the cursor was before them (releaseHeld).
	held         []byte
	heldX, heldY int
	// The bytes at the start of what the stream keeps that the library has.
	early int
	// Addresses of the rows, from when history or find is first asked for (history.go), and
	// the times the terminal was begun again empty, counted or not: what was at an address
	// before is not there after.
	hist     *histState
	restarts uint64
	// Render states other than the frames' brought up to the terminal (rows.go).
	renders uint64

	used   atomic.Uint64
	last   atomic.Uint64
	faults atomic.Uint64
	// The instance holds more than its share, as a copy that could not be
	// followed by a move leaves it; counted in the pool's over.
	overShare atomic.Bool
}

func (s *Screen) start(eng *engine, budget uint32) (err error) {
	m, err := eng.machine()
	if err != nil {
		return err
	}
	defer func() {
		if r := recover(); r != nil {
			m.close()
			// For want of memory when that is why: the instance was made
			// and could not grow into a terminal.
			err = m.mem.refused(fmt.Errorf("screen: %v", r))
		}
	}()
	t := m.newTerm(s.cols, s.rows)
	s.configure(t, s.limit(budget))
	s.p.plant("start", t)
	s.m, s.t, s.budget, s.capped, s.linksAt = m, t, budget, false, s.st.links
	return nil
}

// guard runs fn, which calls into the module. Should the module trap, the
// terminal's contents are lost and it goes on empty: the bytes handed on do
// not depend on the library, so no reader loses any. A failure that is not
// the library's is passed on, to rescue.
func (s *Screen) guard(fn func()) {
	if s.t == nil {
		return
	}
	defer func() {
		if r := recover(); r != nil {
			switch r.(type) {
			case trap:
				s.restart(r)
			case short:
				s.clearFor(r)
			default:
				panic(r)
			}
		}
	}()
	fn()
}

// A short is raised where the terminal's screen could not be kept within
// its memory: the library was refused memory it needed, or the terminal
// could not be brought back under its share. It is begun again (clearFor).
type short string

// clearFor begins the terminal again, empty, as after a failure of the
// library, but in the instance it has: the library went on without memory
// it was refused, which it does without harm to anything but the screen,
// and a new instance would need memory the machine may not have. The
// library is reset and its scrollback dropped, and a terminal still over
// its share is moved when there is room (settle). It is not counted
// towards ending the terminal: what the program wrote is not at fault, and
// it takes megabytes of it each time. Should the reset itself fail, the
// terminal is begun again in a new instance (restart).
func (s *Screen) clearFor(r any) {
	s.faults.Add(1)
	s.restarts++
	s.saved = [2]savedCursor{}
	s.skip()
	faults := s.faults.Load()
	s.guard(func() {
		// What the program set and will not set again goes over the
		// reset: its modes, among them the alternate screen, its scroll
		// region, its keyboard and character sets, its colours.
		modes := s.t.settings(extraModes | extraRegion | extraKittyKeys | extraCharsets | extraPalette)
		s.t.write([]byte{can})
		s.t.write([]byte("\x1bc\x1b[3J"))
		s.configure(s.t, s.limit(s.budget))
		s.t.write(modes)
		// The cell they came with, and the cursor home.
		s.t.write([]byte("\x1b[2J\x1b[H"))
		s.capped, s.linksAt = false, s.st.links
	})
	if s.dead || s.faults.Load() != faults {
		return
	}
	s.fault = fmt.Errorf("%w: %v", ErrRestarted, r)
	// An instance never gives back what it grew to, and one at its share
	// would be refused again within a little output: the empty terminal is
	// moved to a new one, which takes little, or else begun again in one.
	if s.m.memBytes() > s.p.own()/2 {
		s.guard(func() { s.moveTurn(nil) })
		if !s.dead && s.t != nil && s.m.memBytes() > s.p.own() {
			s.restartFor(r, false)
		}
	}
}

// restart begins the terminal again, empty, in a new instance.
func (s *Screen) restart(r any) { s.restartFor(r, true) }

// restartFor is restart; a failure that is not counted does not bring the
// terminal nearer to ending.
func (s *Screen) restartFor(r any, counted bool) {
	s.faults.Add(1)
	s.restarts++
	// The instance is never used again: whatever state the failure left
	// in its memory goes with it. The compiled module is code alone and
	// is shared untouched.
	s.m.close()
	s.m, s.t = nil, nil
	s.saved, s.region = [2]savedCursor{}, s.region[:0]
	s.held = nil
	s.title, s.titleSet = "", s.title != ""
	s.skip()
	now := s.p.now()
	recent := s.recent[:0]
	for _, at := range s.recent {
		if now.Sub(at) < restartWindow {
			recent = append(recent, at)
		}
	}
	if counted {
		recent = append(recent, now)
	}
	s.recent = recent
	eng, err := s.p.engine()
	if err == nil {
		err = s.start(eng, s.budget)
	}
	switch {
	case err != nil:
		// With no instance there is no screen to describe, and a snapshot
		// of nothing would pass for one of an empty terminal: there is
		// none until one can be begun.
		s.rest(fmt.Sprintf("%v, and no screen could be begun again: %v", r, err))
	case len(s.recent) > restartsMax:
		// Output that fails the library every time would otherwise cost
		// an instance and a copy at each failure, without end.
		s.rest(fmt.Sprintf("it failed %d times within %v, last: %v", len(s.recent), restartWindow, r))
	default:
		s.fault = fmt.Errorf("%w: %v", ErrRestarted, r)
	}
}

// rest stops keeping the terminal's screen for a while, after the library
// failed too often or no instance could be had for it. What the program
// writes is still handed on to every reader, as always; the library is not
// given it. The screen stays as it was begun again, empty, at the offset
// the rest began, and a reader that attaches is sent that and what follows.
// The rest ends at the first write after a second, then two, four and so on
// up to restMax, the more rests there were without a quiet restartWindow
// between them; the screen is then begun again, and said to be (Fault).
// Output never ends a terminal: only a failure of this package's own does.
func (s *Screen) rest(why string) {
	now := s.p.now()
	if len(s.recent) == 0 || now.Sub(s.recent[len(s.recent)-1]) >= restartWindow {
		s.rests = 0
	}
	s.resting, s.restUntil = true, now.Add(min(time.Second<<min(s.rests, 16), restMax))
	s.rests++
	s.fault = fmt.Errorf("%w: %s; its screen is not kept until %v", ErrRestarted, why, s.restUntil.Format(time.TimeOnly))
}

// unrest ends a rest that is over: the screen is begun again, empty, and
// kept from here.
func (s *Screen) unrest() {
	if !s.resting || s.p.now().Before(s.restUntil) {
		return
	}
	if s.m != nil {
		s.m.close()
		s.m, s.t = nil, nil
	}
	s.recent = s.recent[:0]
	s.saved, s.region = [2]savedCursor{}, s.region[:0]
	eng, err := s.p.engine()
	if err == nil {
		err = s.start(eng, s.budget)
	}
	if err != nil {
		s.rest(fmt.Sprintf("no screen could be begun again: %v", err))
		return
	}
	s.resting = false
	s.faults.Add(1)
	s.fault = fmt.Errorf("%w: its screen is kept again", ErrRestarted)
}

func (s *Screen) end(err error) {
	s.fault, s.dead = err, true
	if s.m != nil {
		s.m.close()
		s.m, s.t = nil, nil
	}
	s.notOver()
	s.st.out = nil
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
	s.end(fmt.Errorf("%w: %v", ErrEnded, r))
	return true
}

// Fault is nil while nothing has failed. After a failure of the library it
// wraps ErrRestarted: the terminal goes on, its screen and scrollback begun
// again empty, and every byte is still handed on. It wraps ErrEnded after a
// failure of the package itself, after more failures of the library than a
// terminal is begun again for, or when it could not be begun again: Write
// hands on nothing more, and the terminal is to be closed. A failure is one
// terminal's alone.
func (s *Screen) Fault() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.fault
}

// skip counts what the library was still to be given as given, when the
// library that was to have it is gone. A sequence the stream is in the
// middle of is not for the next library either: it would get the end of it
// as text.
func (s *Screen) skip() {
	st := &s.st
	if st.ground >= 0 {
		s.ground = s.off + uint64(st.ground)
	}
	at := st.ground == len(st.lib)
	s.off += uint64(len(st.lib))
	st.lib, st.marks, st.seqAt, st.ground = st.lib[:0], st.marks[:0], 0, -1
	s.early = 0
	if at {
		st.ground = 0
	}
	st.drop = st.st != vtparse.Ground
}

// Faults counts the times the library failed and the terminal was begun
// again empty.
func (s *Screen) Faults() uint64 { return s.faults.Load() }

func (s *Screen) account() {
	var n uint64
	if s.m != nil {
		n = s.m.memBytes()
	}
	if s.m != nil {
		n += uint64(cap(s.m.reply))
	}
	n += uint64(cap(s.st.out) + cap(s.st.lib) + cap(s.st.osc.text) + cap(s.st.osc.held) + len(s.title) + len(s.st.status))
	for _, c := range s.st.copies {
		n += uint64(cap(c))
	}
	if r := s.frames.Load(); r != nil {
		n += uint64(r.builtBytes.Load())
	}
	s.used.Store(n)
	over := s.m != nil && s.m.memBytes() > s.p.own()
	if s.overShare.Swap(over) != over {
		if over {
			s.p.over.Add(1)
		} else {
			s.p.over.Add(-1)
		}
	}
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
	s.written += uint64(len(p))
	if !s.p.roomToGrow() {
		// The room the library may need past the terminal's share is made
		// before it is needed: refused it, the terminal begins again.
		s.p.fit(s, s.p.lim.Terminal/2)
	}
	// A piece at a time, so that what waits for the library is bounded
	// whatever the caller's read is.
	s.unrest()
	for len(p) > 0 && !s.dead {
		n := min(len(p), ioChunk)
		s.st.feed(p[:n])
		p = p[n:]
		if s.resting {
			s.skip()
			continue
		}
		s.guard(s.roomFor)
		s.p.plant("piece", s.t)
		s.guard(s.flushRoomy)
		s.serveFrames()
	}
	s.guard(s.compact)
	if s.dead {
		return nil, s.ground
	}
	// The first copy and the newest are kept: the frame writes the first at once and the last
	// of a burst after its pause, and what comes between is written by neither.
	if n := len(s.st.copies); n > copiesMax {
		s.st.copies = append(s.st.copies[:1], s.st.copies[n-copiesMax+1:]...)
	}
	s.last.Store(s.p.clock.Add(1))
	s.account()
	if s.p.Memory() > s.p.high() {
		s.p.fit(s, 0)
	}
	if s.p.over.Load() > 0 {
		s.p.settleOthers(s)
	}
	return s.st.out, s.ground
}

// What a piece of output is reckoned to need of the pool at most, as text:
// a few of the library's pages.
const pieceRoom = 1 << 20

// roomFor makes room in the pool before a piece of output is given to the
// library: a library refused memory begins the terminal again, and many
// terminals written to at once fill what is left above where cutting
// begins within a write each. Where cutting others makes none, as when
// they are all being written to, this terminal keeps no more scrollback
// than it has until there is room again: the library then takes the pages
// for new rows from its oldest, and needs no memory for them.
func (s *Screen) roomFor() {
	if s.p.Memory() > s.p.high() {
		// Others only: this terminal is cut, if at all, once the write is
		// done, not for each piece of it.
		s.p.fit(nil, 0)
	}
	tight := s.p.Memory() > s.p.high()
	// What a piece of output may need is taken before it is given to the
	// library (flushRoomy gives back what it did not use), however much room
	// there seems to be: terminals written to at once each find the same room,
	// and one that is kept from a processor for a moment finds that the others
	// have taken all of it. A terminal that cannot have it keeps no more
	// scrollback than it has, so that the library takes the pages for new rows
	// from its oldest.
	if s.p.take(pieceRoom) {
		s.m.mem.ahead += pieceRoom
	} else {
		tight = true
	}
	// A terminal that cannot be moved for output (linked), or that output
	// leaves in pieces where the pool has no room past its share, gives up
	// its history before the library is refused memory and the screen is
	// begun again: the library takes the pages for new rows from what that
	// frees. Once it has a quarter of its share in pages again, it gives
	// them up again.
	own, mem, pages := s.p.own(), s.m.memBytes(), s.t.pageBytes()
	if (s.linked() && mem > own-own/8 || tight && mem > pages+own/4) && pages > own/4 {
		s.t.setScrollback(0)
		s.t.setScrollback(s.limit(s.budget))
		s.capped = false
	}
	switch {
	case tight && !s.capped:
		s.capped = true
		s.t.setScrollback(uint32(min(s.t.scrollbackBytes(), uint64(s.limit(s.budget)))))
	case !tight && s.capped:
		s.capped = false
		s.t.setScrollback(s.limit(s.budget))
	}
}

// flushRoomy is flush with room past the terminal's share, which compact
// takes back once the write is done.
//
// Output of many clusters, wide characters, links or colours has the
// library make and drop pages of many sizes, and the module's allocator
// gives memory that is freed back to allocations of the same size alone:
// the instance grows well past what the pages hold, to twice and more. In
// its share alone the library is then refused a page to scroll into or the
// room to keep a cell's style, link or cluster, and goes on without it, or
// fails outright: the screen kept would no longer be the one the program
// drew. Should it be refused all the same, with the machine's limit
// reached, the terminal is begun again rather than kept wrong.
func (s *Screen) flushRoomy() {
	mem := s.m.mem
	mem.open, mem.denied = s.p.roomToGrow() && !s.linked(), false
	defer func() {
		mem.open = false
		mem.settle()
	}()
	s.flush()
	if mem.denied {
		panic(short("the library was refused memory for the output"))
	}
}

// compact moves a terminal that output has grown past its share into a new
// instance, with the newest of its scrollback that fits in three quarters
// of the share. Should output make it do so again before a sixteenth of the
// share is written, the move keeps no more than half the scrollback, so
// that no output has the terminal copied again and again for little.
// Should no move bring it under its share, with the machine's limit
// reached or its screens alone over the share, it is begun again.
func (s *Screen) compact() {
	own := s.p.own()
	if s.t == nil || s.m.memBytes() <= own || s.linked() {
		return
	}
	s.compactions++
	half := uint64(0)
	if s.written < own/16 {
		half = s.t.scrollbackBytes() / 2
	}
	s.written = 0
	most := own / 4 * 3
	more := func(c *term) bool {
		return c.m.memBytes() <= most && (half == 0 || c.scrollbackBytes() < half)
	}
	if !s.moveFor(more, true) && s.m.memBytes() > own && !s.linked() {
		// Room is made the way it is for any terminal: others' scrollback
		// is cut, and this one's.
		s.p.fit(s, s.m.memBytes())
		if s.m.memBytes() > own {
			s.moveFor(more, true)
		}
	}
	if s.m.memBytes() > own {
		panic(short("the terminal could not be brought back under its share"))
	}
}

// linked reports whether the terminal holds a page with all the links a
// page may, which is not copied (copyInTurn). Such a terminal is not moved
// for output: it gives up its history instead (roomFor), and takes no room
// past its share. It is asked again once the program has sent a megabyte
// more of links, which may have pushed the full page out.
func (s *Screen) linked() bool {
	if s.t == nil || !s.t.fullLinks {
		return false
	}
	if s.st.links-s.linksAt > 1<<20/64 {
		s.t.fullLinks, s.linksAt = false, s.st.links
		return false
	}
	return true
}

// moveTurn is move with a turn to copy of its own.
func (s *Screen) moveTurn(more func(c *term) bool) bool {
	return s.moveFor(more, false)
}

// moveFor is moveTurn; for output, a terminal with a page full of links is
// not moved (linked).
func (s *Screen) moveFor(more func(c *term) bool, output bool) bool {
	s.forOutput = output
	defer func() { s.forOutput = false }()
	defer s.m.e.copyTurn()()
	return s.move(0, more, true)
}

// flush gives the library what has been read up to the last place between
// sequences, and looks at it wherever the stream marked. The library then
// stands exactly at the offset reported, so that a snapshot and the bytes
// handed on after the offset never hold the same output twice.
func (s *Screen) flush() {
	st := &s.st
	if len(st.lib)-max(st.ground, 0) > tailMax {
		st.force()
	}
	// A sequence kept from the library has ended: the bytes of it are
	// behind the library all the same.
	passed := st.gap > 0 && !st.drop
	if passed {
		s.off += uint64(st.gap)
		st.gap = 0
	}
	upto := st.ground
	if upto < 0 || (upto == 0 && !passed) {
		return
	}
	// What a frame gave the library early is not given again.
	fed := min(s.early, upto)
	s.early -= fed
	s.held = nil
	later := st.marks[:0]
	for _, mk := range st.marks {
		if mk.at > upto {
			// Past what the library is given now: a string was ended by
			// the first byte of a sequence that has not ended itself.
			mk.at -= upto
			later = append(later, mk)
			continue
		}
		at := max(mk.at, fed)
		s.t.write(st.lib[fed:at])
		fed = at
		s.event(mk.kind)
	}
	st.marks = later
	s.t.write(st.lib[fed:upto])
	st.lib = st.lib[:copy(st.lib, st.lib[upto:])]
	st.seqAt = max(st.seqAt-upto, 0)
	s.off += uint64(upto)
	st.ground = 0
	// The two parsers differ on input no program sends by accident, and a
	// place may have been made inside what the library takes for a
	// sequence. Where the frame's stands between sequences and the
	// library's does not, CAN ends what the library was in.
	if !s.t.ground() {
		s.t.write([]byte{can})
		if !s.t.ground() {
			panic(trap("the library stands inside a sequence after CAN"))
		}
	}
	s.ground = s.off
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
	case markSwitch:
		s.wasAlt = i == 1
		s.regionWas = s.t.state(0, extraRegion, s.regionWas[:0])
	case markSwitched:
		switch {
		case !s.wasAlt && i == 1:
			s.region = append(s.region[:0], s.regionWas...)
			if len(s.region) > 0 {
				s.setRegion(nil)
			}
		case s.wasAlt && i == 0:
			if !bytes.Equal(s.regionWas, s.region) {
				s.setRegion(s.region)
			}
		}
	case markKeys:
		// Back to the older encoding, as if the sequence had not come: the library is
		// never asked to encode keys, but it answers what it holds of them.
		s.t.write([]byte("\x1b[<99u\x1b[=0;1u"))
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
	case markStatusAsked:
		// Bounded with the library's own answers, which a program that floods queries and
		// reads none loses past replyMax.
		if len(s.m.reply)+len(statusAnswer) <= replyMax {
			s.m.reply = append(s.m.reply, statusAnswer...)
		}
	case markTitle:
		if title := cleanTitle(s.t.title()); title != s.title {
			s.title, s.titleSet = title, true
		}
	}
}

// setRegion makes region, as VT text, the library's scroll region; nil is
// the whole screen. The sequence that sets a region also sends the cursor
// home, so the cursor is put back where it was: on its cell, which is all
// of its place but for a character waiting at the right edge to wrap. That
// is lost here, where a region and a switch of screens meet it.
func (s *Screen) setRegion(region []byte) {
	x, y := s.t.cursor()
	origin := s.t.mode(modeOrigin)
	if origin {
		// So that the position counts from the screen's corner.
		s.t.setMode(modeOrigin, false)
	}
	if len(region) == 0 {
		region = []byte("\x1b[r")
	}
	s.t.write(region)
	s.t.write(strconv.AppendInt(append(strconv.AppendInt([]byte("\x1b["), int64(y+1), 10), ';'), int64(x+1), 10))
	s.t.write([]byte{'H'})
	if origin {
		s.t.setMode(modeOrigin, true)
	}
}

// Resize changes the terminal's size. A size no screen has is refused with
// ErrSize, as is one the library cannot bring the terminal to, and a larger
// screen than the machine's limit has room for with ErrFull; the terminal
// is then as it was, contents and size. A terminal near its limit may lose
// the oldest of its scrollback to a resize that is taken, never all of it
// and never its screens.
func (s *Screen) Resize(cols, rows uint16) error {
	return s.p.withRoom(resizeWait, func(over <-chan struct{}) (busy []*Screen, err error) {
		err = s.resize(cols, rows, over, &busy)
		return busy, err
	})
}

// resize is Resize without waiting for a terminal that is busy: those are in
// busy. Room is made with turns to copy had before over is closed.
func (s *Screen) resize(cols, rows uint16, over <-chan struct{}, busy *[]*Screen) (err error) {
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
	if to, from := cells(int(cols), int(rows)), cells(s.cols, s.rows); to > from {
		if s.p.Memory()+to-from > s.p.high() {
			*busy = s.p.fitBefore(s, to-from, over)
		}
		if s.p.Memory()+to-from > s.p.lim.Machine {
			return ErrFull
		}
	}
	s.guard(s.histMoved)
	// Before the library is asked: should the terminal's own instance fail,
	// the terminal begins again at the size it is now meant to have.
	wasCols, wasRows, was := s.cols, s.rows, s.budget
	s.cols, s.rows, s.budget = int(cols), int(rows), budget
	faults := s.faults.Load()
	taken := false
	s.guard(func() {
		s.p.plant("resize", s.t)
		active := 0
		if s.t.alternate() {
			active = 1
		}
		m, t := s.resized(int(cols), int(rows), budget)
		if t == nil {
			return
		}
		_, y0 := s.t.cursor()
		g0 := base(s.t.scrollbackRows())
		// Answers the old instance still held go with the terminal.
		m.reply = append(m.reply, s.m.reply...)
		s.m.close()
		s.m, s.t = m, t
		taken = true
		s.histMoved()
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
	})
	if s.dead {
		return s.fault
	}
	if !taken && s.faults.Load() == faults {
		// Refused: the terminal's own instance was not touched, but for
		// what writing it out for the copies took.
		s.cols, s.rows, s.budget = wasCols, wasRows, was
		s.guard(func() { s.settle() })
		if s.dead {
			return s.fault
		}
		s.account()
		if s.m != nil && s.p.Memory()+s.m.memBytes() > s.p.lim.Machine {
			return ErrFull
		}
		return ErrSize
	}
	s.guard(func() { s.settle() })
	if s.dead {
		return s.fault
	}
	s.guard(s.relocateHeld)
	s.spent = false
	s.account()
	return nil
}

// The times a resize is tried: with all the scrollback, then with a half, a
// quarter and an eighth of it.
const resizeTries = 4

// resized gives the terminal at a new size, in a new instance, and leaves
// the terminal's own as it is: the library makes the resized rows beside
// the old ones, has no room for both in a terminal near its limit, and says
// nothing of what a resize that failed halfway left behind. So the resize
// is done on a copy. Where the copy has no room for it, the oldest of the
// copy's scrollback goes first, half of it at each try; a resize that would
// cost more than seven eighths of the scrollback is refused, and nil is
// returned: whoever may resize a terminal cannot empty it.
func (s *Screen) resized(cols, rows int, budget uint32) (*machine, *term) {
	eng, err := s.p.engine()
	if err != nil {
		return nil, nil
	}
	held := s.t.scrollbackBytes()
	for try := 0; try < resizeTries; try++ {
		keep := uint32(min(held>>try, uint64(budget)))
		if m, t := s.resizedCopy(eng, cols, rows, budget, keep, try > 0); t != nil {
			return m, t
		}
	}
	return nil, nil
}

func (s *Screen) resizedCopy(eng *engine, cols, rows int, budget, keep uint32, shed bool) (m *machine, t *term) {
	m, err := eng.machine()
	if err != nil {
		return nil, nil
	}
	done := false
	defer func() {
		r := recover()
		if !done {
			m.close()
			m, t = nil, nil
		}
		if _, library := r.(trap); r != nil && !library {
			panic(r)
		}
	}()
	var more func(c *term) bool
	if shed {
		more = func(c *term) bool { return c.scrollbackBytes() < uint64(keep) }
	}
	t, ok := s.t.copyTo(m, more)
	if !ok {
		return
	}
	if shed {
		s.configure(t, min(keep, s.limit(budget)))
	} else {
		s.configure(t, s.limit(budget))
	}
	s.p.plant("resized", t)
	// The library makes the resized rows beside the old ones: the copy is
	// given the room past the terminal's share for it, and Resize moves it
	// back under the share afterwards.
	m.mem.open = true
	t.resize(cols, rows)
	m.mem.open = false
	t.setScrollback(s.limit(budget))
	done = true
	return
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
	if s.m != nil {
		e.Bells, s.m.bells = s.m.bells, 0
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
		s.frames.Store(nil)
		s.used.Store(0)
		s.notOver()
		s.p.give(besideMax)
	}
	s.mu.Unlock()
	s.p.mu.Lock()
	delete(s.p.screens, s)
	s.p.mu.Unlock()
}

// shrinkBefore is shrink with turns to copy had before over is closed.
func (s *Screen) shrinkBefore(over <-chan struct{}) (cut bool) {
	s.over = over
	defer func() { s.over = nil }()
	return s.shrink()
}

// shrink drops the older half of the scrollback and reports whether
// anything was given back.
func (s *Screen) shrink() (cut bool) {
	if s.closed || s.dead || s.t == nil {
		return false
	}
	before := s.used.Load()
	refused, tried := false, false
	s.guard(func() {
		// One that a copy left over its share has that much to give first.
		s.settle()
		if s.spent || s.t.scrollbackRows() == 0 && s.m.memBytes() <= s.p.base.Load()+cells(s.cols, s.rows)+s.p.lim.Terminal/8 {
			return
		}
		tried = true
		refused = !s.cutIfRoom()
		// A cut whose copy failed after it was written out.
		s.settle()
	})
	s.account()
	gave := s.used.Load() < before
	if !tried || refused {
		// The pool had no room for the copy just now, with others being
		// cut or copied. The terminal has as much to give as it had, and is
		// asked again when room is next looked for.
		return gave
	}
	// The library drops whole pages of rows; a terminal down to its last
	// has no more to give until it is written to again.
	s.spent = !gave
	return gave
}

// cut moves the terminal to an instance that holds the newer half of its
// scrollback's bytes.
func (s *Screen) cut() { s.cutIfRoom() }

// cutIfRoom is cut. It reports false, and leaves the terminal as it was,
// when the pool has no room for the smaller instance or no turn in time.
func (s *Screen) cutIfRoom() bool {
	half := s.t.scrollbackBytes() / 2
	// The turn to copy comes first and the room second: a cut that waits
	// behind others' copies would otherwise hold room that does nothing,
	// while terminals that could grow into it are refused. Taking the room
	// never waits.
	done, ok := s.m.e.copyTurnBefore(s.over)
	if !ok {
		return false
	}
	defer done()
	// Room for the instance the terminal moves to is taken before it is
	// made: for a moment both instances are held, and with many terminals
	// cut at once there is not room for every copy. The room is a
	// reckoning, and a copy that needs more than it asks a pool that may by
	// then be full; it then fails, and the terminal stays as it was.
	room := s.copyRoom(half)
	if !s.p.take(room) {
		return false
	}
	// The room is this function's to give back until the new instance has
	// it: the library may fail between the two.
	mine := true
	defer func() {
		if mine {
			s.p.give(room)
		}
	}()
	s.p.plant("cut", s.t)
	mine = false
	// Nothing is dropped from the terminal itself: the copy is given the
	// newer half, and the terminal moves only to a copy that holds less.
	// The terminal's instance grows past its share to be written out only
	// when the pool has room for that as well: a cut is how room is made,
	// and one that fails would otherwise leave the terminal larger than it
	// found it.
	s.move(room, func(c *term) bool { return c.scrollbackBytes() < half }, s.p.roomToGrow())
	return true
}

// What an instance holds beside its rows once a terminal is copied into
// it, with room to spare, and how much more than the library's count of its
// rows the rows of a copy have been seen to take: rows of text take their
// count, rows with a colour or a link of their own for every cell near
// three times it.
const (
	copyBeside = 2 << 20
	copyRows   = 3
)

// copyRoom is what is taken of the machine's limit for the instance a
// terminal is cut into, when drop bytes of its scrollback go first. It is
// the less of two reckonings: the instance the terminal has without what is
// dropped, and what the rows that stay take in a new one. The second is far
// the less for a terminal that grew large and was cleared: its instance
// never shrank, and its copy is small. An instance that needs more than was
// taken for it asks the pool for the rest as it grows.
func (s *Screen) copyRoom(drop uint64) uint64 {
	mem := s.m.memBytes()
	byInstance := mem - min(drop, mem) + 8*pageSize
	pages := s.t.pageBytes()
	byRows := copyRows*(pages-min(drop, pages)) + copyBeside
	return min(byInstance, byRows, s.p.lim.Terminal)
}

// settle brings a terminal whose instance holds more than its share back
// under it, by moving it to a new instance (move).
//
// The library needs working memory to write a terminal out for a copy, as
// much as the terminal's largest page; and the module's allocator gives
// memory that is freed back to allocations of the same size alone, so a
// terminal that output has filled has no room for it in its share, however
// much of its scrollback is dropped. So the instance is given room past its
// share for that (linear.open), and a terminal that stays where it is after
// the copy is moved back under it here: an instance never gives memory
// back, a new one holds what the terminal needs and no more.
//
// The move needs a copy itself, and fails when the pool has no room for
// one or the library fails in it. It is then tried again no sooner than a
// second later, two, four and so on up to a minute, at the next snapshot,
// resize or cut of the terminal; a cut is what the pool asks of every
// terminal when it needs room, so an idle one is not left over its share.
func (s *Screen) settle() {
	own := s.p.own()
	if s.t == nil || s.m.memBytes() <= own {
		return
	}
	now := s.p.now()
	// Unless a terminal's worth of room has come back since.
	if now.Before(s.settleAt) && s.p.Memory()+s.p.lim.Terminal > s.settlePool {
		return
	}
	done, ok := s.m.e.copyTurnBefore(s.over)
	if !ok {
		return
	}
	defer done()
	// Like a cut, it may not grow the terminal further in a pool without
	// the room for that.
	if s.move(0, nil, s.p.roomToGrow()); s.m.memBytes() <= own {
		s.settleFails = 0
		return
	}
	// Each try costs up to two copies of the whole terminal under its lock
	// and a turn to copy; one that failed is not tried again at once.
	s.settleFails = min(s.settleFails+1, 6)
	s.settleAt, s.settlePool = now.Add(time.Second<<s.settleFails), s.p.Memory()
}

// notOver takes a terminal that no longer has an instance out of the pool's
// count of those over their share.
func (s *Screen) notOver() {
	if s.overShare.Swap(false) {
		s.p.over.Add(-1)
	}
}

// roomToGrow reports whether the pool has room for a terminal's instance
// to grow past its share by as much as it may.
func (p *Pool) roomToGrow() bool { return p.Memory()+p.lim.Terminal/2 <= p.lim.Machine }

// settleOthers tries to bring every other terminal that a copy left over
// its share back under it, as far as their back-off allows: an idle one is
// otherwise not asked until the pool is near its limit. A terminal that is
// busy is passed over; a failure in one is that terminal's alone.
func (p *Pool) settleOthers(cur *Screen) {
	p.mu.Lock()
	list := make([]*Screen, 0, p.over.Load())
	for s := range p.screens {
		if s != cur && s.overShare.Load() {
			list = append(list, s)
		}
	}
	p.mu.Unlock()
	for _, s := range list {
		func() {
			if !s.mu.TryLock() {
				return
			}
			defer s.mu.Unlock()
			defer func() { s.rescue(recover()) }()
			if s.closed || s.dead {
				return
			}
			s.guard(s.settle)
			s.account()
		}()
	}
}

// rebuild moves the terminal to a new instance of the module, which is the
// only way an instance's memory goes back to the system: a wasm memory
// grows and never shrinks. Should the copy fail, the terminal stays in the
// instance it has, and the new one is closed.
func (s *Screen) rebuild() {
	defer s.m.e.copyTurn()()
	s.move(0, nil, true)
}

// move is rebuild for a caller that has a turn to copy, with room, which
// the caller took of the machine's limit for the new instance; what is left
// of it goes back. With more set, the copy is given its scrollback as more
// says (copyInTurn), and the terminal moves to it only when it holds less
// than the terminal's own instance.
//
// A copy is read in with room past the terminal's share, which the library
// needs for working memory; should it hold more than the share once read,
// it is made again with only as much of the newest scrollback as leaves a
// quarter of the share free. Only a terminal that filled its share with
// pages of many clusters, links or colours goes without the oldest of it.
//
// Should that copy hold more than the share as well, its screens and the
// pages they share with the newest scrollback alone take that much: the
// library reads each page back in at the size it had grown to, and needs
// working memory beside it of about the same. The terminal then keeps half
// as many bytes of scrollback from here on, and is copied again, up to
// moveTries times.
func (s *Screen) move(room uint64, more func(c *term) bool, grow bool) (moved bool) {
	moved, over := s.moveIn(room, more, grow)
	most := s.p.own() / 4 * 3
	fits := func(c *term) bool { return c.m.memBytes() <= most && (more == nil || more(c)) }
	for try := 0; over && !moved && try < moveTries; try++ {
		if try > 0 {
			s.lower = uint32(s.t.scrollbackBytes() / 2)
			s.t.setScrollback(s.limit(s.budget))
		}
		moved, over = s.moveIn(0, fits, grow)
	}
	return moved
}

// The copies a move makes after the first, at most.
const moveTries = 3

// limit is the scrollback, in bytes, the terminal keeps at a size whose
// budget this is: the budget, or less for a terminal whose pages could not
// be copied within its share (move).
func (s *Screen) limit(budget uint32) uint32 {
	if s.lower != 0 {
		return min(budget, s.lower)
	}
	return budget
}

// moveIn is one try of move. over reports a copy that was made and held
// more than the terminal's share.
func (s *Screen) moveIn(room uint64, more func(c *term) bool, grow bool) (moved, over bool) {
	eng, err := s.p.engine()
	if err != nil {
		s.p.give(room)
		return
	}
	m, err := eng.machineWith(room)
	if err != nil {
		return
	}
	defer m.mem.settle()
	defer func() {
		r := recover()
		if !moved {
			m.close()
		}
		if _, library := r.(trap); r != nil && !library {
			panic(r)
		}
	}()
	alt, rows := s.t.alternate(), s.t.scrollbackRows()
	t, ok := s.t.copyInTurn(m, more, grow, s.forOutput)
	if !ok {
		if s.t.fullLinks {
			s.linksAt = s.st.links
		}
		return false, false
	}
	if m.memBytes() > s.p.own() {
		return false, true
	}
	if more != nil && m.memBytes() >= s.m.memBytes() {
		return false, false
	}
	s.configure(t, s.limit(s.budget))
	s.capped = false
	s.p.plant("rebuild", t)
	s.histMoved()
	// Answers the old instance still held go with the terminal.
	m.reply = append(m.reply, s.m.reply...)
	s.m.close()
	s.m, s.t = m, t
	moved = true
	s.histMoved()
	// The primary screen's saved row is counted from the top of the
	// scrollback, which is now nearer: it moves by the rows that went, and
	// one that was on a row that went is on the first there is. While the
	// alternate screen shows, how many went is not known here; the row is
	// asked of the library when it is next needed.
	if r := &s.saved[0]; r.set && more != nil {
		if alt {
			r.stale = true
		} else {
			r.row = max(r.row-(base(rows)-base(s.t.scrollbackRows())), 0)
		}
	}
	return moved, false
}

// cleanTitle is a title without the control characters, which would end the
// string that carries it and leave the rest as text, and no longer than
// titleMax bytes.
func cleanTitle(title string) string {
	title = strings.Map(func(r rune) rune {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
			return -1
		}
		return r
	}, strings.ToValidUTF8(title, ""))
	if len(title) > titleMax {
		n := titleMax
		for n > 0 && !utf8.RuneStart(title[n]) {
			n--
		}
		title = title[:n]
	}
	return title
}
