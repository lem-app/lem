// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"errors"
	"net"
	"os"
	"os/exec"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// Limits bound what the holder keeps. The screens bound their own memory; these bound the
// number of things and the bytes waiting for subscribers.
type Limits struct {
	Terminals int
	// Of one terminal. One place is the typist's: viewers have one fewer.
	Subscribers int
	Connections int
	// Output one subscriber may have waiting before it is given a snapshot in its place.
	SubQueue int64
	// Output a subscriber may have waiting, once it has had its snapshot, before it falls
	// behind on purpose: what waits is dropped, and it is sent the screen as it then stands.
	// The program is never held back for a subscriber, so this is how far one may lag.
	// Its connection and the engine take little ahead of it, and the engine takes as the
	// browser draws, so a browser that draws slower than the program writes is given the
	// screen and not every byte. A program that writes a little at a time never comes near
	// it.
	Lag int64
	// Output waiting for all of one terminal's subscribers, and for every terminal's together.
	// Viewers have a part of each; the rest is the typists' alone.
	TerminalQueue int64
	MachineQueue  int64
	// Snapshots on their way to the owner's subscribers, every terminal's together, and to
	// guests'. They are counted apart from the output that waits: a snapshot is never thrown
	// away for what comes after it. The owner's and guests' are counted apart, and one that
	// both hold is counted in both, so nothing a guest holds is ever the owner's to wait for.
	// Each terminal's first may pass its bound, and so may a few screens alone, up to twice it
	// in all (see admit).
	//
	// So the most the holder holds of snapshots is 2*Snapshots of the owner's and
	// 2*GuestSnapshots of guests', and, counted nowhere, what is being composed: no more than
	// two at once (the emulator's turns), each at most three times its text (the emulator's
	// buffer, its sieved copy, and the frames cut from it before they are counted). A screen
	// is at most 16 MiB, described in at most some 58 MiB. With the defaults that is
	// 256 MiB + 64 MiB + 2*3*58 MiB = 668 MiB, some 700 million bytes, at the worst.
	//
	// Beyond it: the owner's last snapshot of a terminal whose shell has exited is counted
	// whatever the room, so that the owner is never sent an exit in place of the screen. Each
	// such terminal has one, some 58 MiB at the most, until the owner's last subscriber that
	// is owed it has it or has gone.
	Snapshots      int64
	GuestSnapshots int64
	// The shortest time from the end of one snapshot to a subscriber to the next one to it,
	// while the program goes on writing: once it stops, a subscriber that is behind is given
	// the screen at once. Two frames: a subscriber that has a screen drawn is sent the screen
	// alone while the program writes, which is small, and the whole once it stops.
	ResyncGap time.Duration
	// How long a new subscriber waits for a string the program has not ended, and that is too
	// long to be sent from its start, before it is given the screen as it stood before the
	// string. Most such strings are an image or a long link and end within the wait.
	GroundWait time.Duration
	// The shortest time from one snapshot made for a terminal's viewers to the next: viewers
	// that are owed one meanwhile wait, and are given the next together.
	ViewerSnapshotGap time.Duration
}

func (l Limits) withDefaults() Limits {
	if l.Terminals <= 0 {
		l.Terminals = 1000
	}
	if l.Subscribers <= 0 {
		l.Subscribers = 32
	}
	if l.Connections <= 0 {
		l.Connections = 1024
	}
	if l.SubQueue <= 0 {
		l.SubQueue = 1 << 20
	}
	if l.TerminalQueue <= 0 {
		l.TerminalQueue = 8 << 20
	}
	if l.MachineQueue <= 0 {
		l.MachineQueue = 128 << 20
	}
	if l.Snapshots <= 0 {
		l.Snapshots = 128 << 20
	}
	if l.GuestSnapshots <= 0 {
		l.GuestSnapshots = l.Snapshots / 4
	}
	if l.Lag <= 0 {
		l.Lag = 128 << 10
	}
	if l.ResyncGap <= 0 {
		l.ResyncGap = 33 * time.Millisecond
	}
	if l.GroundWait <= 0 {
		l.GroundWait = 250 * time.Millisecond
	}
	if l.ViewerSnapshotGap <= 0 {
		l.ViewerSnapshotGap = 500 * time.Millisecond
	}
	return l
}

// What viewers may have waiting in one terminal: the rest, one subscriber's queue when the
// bound is large enough, is left to the typist.
func (l Limits) viewersOfTerminal() int64 {
	if l.TerminalQueue >= 2*l.SubQueue {
		return l.TerminalQueue - l.SubQueue
	}
	return l.TerminalQueue / 2
}

const (
	readChunk = 32 << 10
	// Output kept past the last point between sequences, so a snapshot cut there can be followed
	// by the start of what is in progress. Text and the head of a sequence never run this far
	// past such a point: the screen makes a point in text that has gone this long without one,
	// and ends a head long before. Only a string does, one of more than this many bytes that
	// has not ended: a subscriber that arrives during it is given the screen as it stood
	// before it, which is all there is to see until it ends, and the stream once it has.
	tailMax = 256 << 10
	// A title or status record longer than this is cut: both ride in every snapshot's header.
	labelMax = 4 << 10
	// How long a shell that has exited may leave output unread in its terminal.
	drainWait = 500 * time.Millisecond
	// From the hangup to the kill of a terminal being closed.
	killGrace = 2 * time.Second
	// A subscriber that takes nothing for this long is dropped; the engine attaches again.
	writeTimeout = 30 * time.Second
	// How often a subscriber owed a snapshot looks again whether it may have one; one that has
	// the screen as it stood before a string the program has not ended, less often: it waits
	// on the program, not on output stopping.
	staleRetry = 5 * time.Millisecond
	heldRetry  = 50 * time.Millisecond
	// A subscriber may lag by what it takes in lagTime, and no less than minLag; its pace is
	// measured over writes that waited paceSpan in all.
	lagTime  = 50 * time.Millisecond
	minLag   = 16 << 10
	paceSpan = 100 * time.Millisecond
	// A connection that takes this many lags of bytes with hardly a wait takes all it is given.
	fastBytes = 8
	// A write that waited this long waited for the link; a shorter one found room.
	blocked = 100 * time.Microsecond
	// A subscriber sent the screen alone is owed the whole once it has kept up this long. One
	// that falls behind again after a whole one waits wholeTimes as long as that one took to
	// be taken, twice that the next time, up to wholeWaitMost; once it has kept up wholeReset
	// after a whole one, it starts again (see wholeDue).
	keptUp        = 100 * time.Millisecond
	wholeTimes    = 3
	wholeWaitMost = time.Minute
	wholeReset    = 30 * time.Second
	// A program silent this long, and longer than the last whole one took, has stopped: the
	// whole one goes, whatever the wait.
	wholeSilent     = time.Second
	wholeSilentMost = 8 * time.Second
	// A write that waits this soon after a whole snapshot was written waits for it to be taken.
	wholeOpenFor = 10 * time.Second
	// A guest is given a snapshot no more often than this while the program writes.
	guestResyncGap = time.Second
	// Output that has stopped for this long has stopped: a subscriber behind is due the screen.
	dryWait = 10 * time.Millisecond
	// How long what a typist that has gone had sent may take to be read: it is all there already.
	lastKeysWait = 5 * time.Second
	// The send buffer of a subscriber's connection: what the kernel holds ahead of the engine
	// is lag the holder cannot see, so it is small.
	subBuffer = 32 << 10
	// A screen's answers that may wait for a program that is not reading. Past it they are
	// dropped: a program that asks without end and reads nothing is owed no answer.
	replyMax = 1 << 20
	// How often a terminal being closed is looked at again.
	killTick = 50 * time.Millisecond
	// A program's copies passed on to its typists, in any one copyWindow. The screen keeps the
	// last few of each read; a program that copies without end would otherwise have as many
	// passed on as it is read.
	copyBurst  = 4
	copyWindow = time.Second
)

type term struct {
	// The window in use, whose colours the screen answers from, and whether any typed yet;
	// the colours the screen is to take next, and whether a goroutine gives them (colours.go).
	using        *sub
	typedAny     bool
	coloursNext  *screen.PageColours
	coloursAsked bool
	colouring    bool
	srv          *Server
	id           string
	pid          int

	// scrMu is held for everything asked of the screen, and by the reader from the moment it
	// gives the screen output until the subscribers have been offered it: whoever holds it
	// knows that the screen stands exactly where ground says, which is what lets a snapshot be
	// made without mu. It is taken before mu, never after. Only this terminal's reader, its
	// resizes and its other snapshots ever wait for it.
	scrMu sync.Mutex
	// mu is held for moments only, never across a call into the screen: a status, a list, an
	// attach, a typist's key and a close wait for nothing a screen does.
	mu         sync.Mutex
	pty        *os.File
	cmd        *exec.Cmd
	cols, rows uint16
	// nil once the shell has exited and its last subscribers have their snapshot, or once the
	// screen has failed. Set to nil with both locks held.
	scr Screen
	// Bytes the screen has taken, the last offset between sequences, and the bytes from
	// tailStart to total.
	total, ground, tailStart uint64
	tail                     []byte
	title, status            string
	// The last fault the screen reported, so that the next one is seen to be new.
	fault error
	subs  map[*sub]struct{}
	// Output waiting for all subscribers and for the viewers among them.
	queued, viewQueued int64
	// The size of the last whole snapshot: what the next one is taken to need before it is
	// made. And that of the last of the screen alone, which says nothing of the screen once it
	// has changed: the offset and size it was made at.
	snapSize, screenSize   int64
	screenAt               uint64
	screenCols, screenRows uint16
	// Bytes of this terminal's snapshots that some subscriber of the owner's, and of a
	// guest's, is still to be sent (see admit), and the last one made while any subscriber
	// has it.
	shots [2]held
	last  *shot
	// For the owner's subscribers and for guests', apart: the soonest another whole snapshot,
	// and another of the screen alone, may be made for them, and when one was last made for a
	// viewer. What a guest makes the holder do never puts the owner's next snapshot off, and
	// the time a whole one took never puts off a screen.
	nextWhole  [2]time.Time
	nextScreen [2]time.Time
	viewSnap   [2]time.Time
	// When the screen last took output.
	lastFeed time.Time
	// The reader has output in hand that the screen has not all taken.
	feeding atomic.Bool
	// The size last asked for and not yet looked at, and whether a goroutine is at it.
	sizeAsk *sizeAsk
	sizing  bool
	// The copies passed on since copyAt, and whether word of one too long was.
	copies  int
	tooLong bool
	copyAt  time.Time
	running bool
	lost    bool
	// When a bell last went to subscribers of frames (rows.go).
	bellAt time.Time
	// A guest's find runs (history.go): one at a time a terminal, and when the last began.
	guestFind   bool
	guestFindAt time.Time
	exitCode    *int
	signal      string

	// life orders the collecting of the shell against every signal sent by number. The shell
	// is collected only with life held, so while life is held and reaped is false the shell,
	// running or exited, still has its process ID: the number is its own, its session's and
	// its process group's, and the kernel gives it to nothing else.
	life   sync.Mutex
	reaped bool
	// Set once the terminal is being ended, and closed when that is done. The shell is not
	// collected in between.
	killed chan struct{}
	// Closed when the shell has exited.
	exited chan struct{}

	inMu sync.Mutex
	inQ  []input
	// Bytes of the screen's answers among them.
	replies int
	inWake  chan struct{}

	readDone chan struct{}
	done     chan struct{}
}

// input is bytes for the shell and the typist they came from; nil for a screen's answer.
type input struct {
	p    []byte
	from *sub
}

type sub struct {
	// The page's colours, when its frame said them.
	colours *screen.PageColours
	t       *term
	conn    net.Conn
	view    bool
	// The engine attached it for a guest.
	guest bool
	// Sent frames of the screen in place of snapshots and output (rows.go), and answers of
	// history and find (history.go); set before run.
	rows  *rowPump
	asker *asker

	// All under t.mu.
	// A snapshot on its way: sent before anything in q, and never dropped for it. shotAt is
	// its next frame, snapBytes what is left of it from there. Set by hold and cleared by
	// letGo, and nowhere else. then is the terminal's last snapshot, made at its shell's exit
	// while this one was still on its way, and sent after it.
	shot      *shot
	then      *shot
	shotAt    int
	snapBytes int64
	q         [][]byte
	queued    int64
	// The frame being written, of a snapshot or of q.
	writing     int64
	writingSnap bool
	writingShot *shot
	// It is owed a snapshot: it is new, or it fell behind and what waited for it was dropped.
	stale      bool
	staleSince time.Time
	// It has the screen as it stood before a string the program has not ended, and is sent
	// nothing more until that string has ended.
	held bool
	// It has had a snapshot of the screen as it is, the last of them sent by lastSnap.
	synced   bool
	lastSnap time.Time
	// The pace its connection takes bytes at, 0 while it takes them as fast as they come,
	// and what is being measured of it.
	pace      float64
	paceBytes int64
	paceTook  time.Duration
	// Bytes it took at once.
	freeBytes int64
	// Its last snapshot was the screen alone, and it is owed the whole (whole): the scrollback
	// it skipped. When the last whole one began to be written and when it was, how long it
	// took to be taken, and how many times it fell behind again soon after one.
	screenOnly, whole bool
	// There was no room for the whole one it is owed: it is given the screen alone, and the
	// whole once there is.
	short                 bool
	wholeBegan, wholeDone time.Time
	wholeTook             time.Duration
	// How long nothing was there to be written since the last whole snapshot, and when the last
	// write ended.
	wholeIdle time.Duration
	wroteLast time.Time
	wholeSize int64
	wholeOpen bool
	backoff   int
	// Nothing follows what is queued.
	last bool
	gone bool
	// Input of this typist's that the terminal has taken and the typist has not been told of.
	taken int
	// Under t.inMu: input of this typist's that waits for the program.
	inWaiting int

	wake chan struct{}
}

// shot is one snapshot as the frames that carry it, with the output after its offset that the
// tail held. Every subscriber owed a snapshot of the terminal as it stands is given the same
// one: its bytes are held once until the last subscriber it was given to has written it or
// gone, and counted once for the owner's subscribers that hold it and once for guests'. A
// terminal with many subscribers, a guest's among them, costs no more than one snapshot for
// all who are owed one at the same moment.
type shot struct {
	frames [][]byte
	size   int64
	// What the terminal stood at when it was made: one still on its way is given again only
	// while nothing has changed since.
	total      uint64
	cols, rows uint16
	alone      bool
	// It is the screen alone, without the scrollback: what a subscriber that fell behind is
	// sent while the program writes, so that its screen is drawn current at once. The whole
	// follows once the program stops.
	screen bool
	// The owner's subscribers that hold it, and guests'.
	refs [2]int
}

// lag is how much output may wait for s before it falls behind: what it takes in lagTime at
// the pace its connection has been taking it, within Limits.Lag and minLag. A subscriber at
// the end of a slow link is then never more than that far behind, where a fixed amount
// would be seconds of it.
func (s *sub) lag() int64 {
	most := s.t.srv.lim.Lag
	if s.pace <= 0 {
		return most
	}
	return min(most, max(minLag, int64(s.pace*lagTime.Seconds())))
}

// drained counts n bytes written to s's connection in took. Only writes that waited are a
// measure of its pace: one the kernel took at once says only that there was room.
func (s *sub) drained(n int, took time.Duration) {
	if took < blocked {
		// Taken at once: room says nothing of the link's pace, and many such bytes with
		// hardly a wait between them say it takes all it is given.
		s.freeBytes += int64(n)
		if s.freeBytes >= fastBytes*s.t.srv.lim.Lag && s.paceTook < paceSpan/4 {
			s.pace = 0
			s.paceBytes, s.paceTook, s.freeBytes = 0, 0, 0
		}
		return
	}
	s.paceBytes += int64(n)
	s.paceTook += took
	if s.paceTook >= paceSpan {
		s.pace = float64(s.paceBytes) / s.paceTook.Seconds()
		s.paceBytes, s.paceTook, s.freeBytes = 0, 0, 0
	}
}

// wholeDue says whether s, sent the screen alone, may be sent the whole now. It has kept up
// for keptUp, and the terminal may be described whole again. The first whole one after it fell
// behind comes then. One that falls behind again soon after a whole one waits wholeTimes as
// long as that one took to be taken, and twice as long for each time more, up to
// wholeWaitMost: history is paid for, and what is live comes first, at whatever pace the link
// takes it. A program that has stopped for longer than the last whole one took, and for
// wholeSilent, has the whole sent whatever the wait; one silent for wholeSilentMost has it
// sent whatever the last took.
func (s *sub) wholeDue(now time.Time) bool {
	if !s.screenOnly || s.stale || s.last || now.Sub(s.lastSnap) < keptUp || now.Before(s.t.nextWhole[s.class()]) {
		return false
	}
	if s.backoff == 0 || s.wholeDone.IsZero() {
		return true
	}
	if silent := now.Sub(s.t.lastFeed); silent >= min(wholeSilentMost, max(wholeSilent, s.wholeTook)) {
		// The program has stopped for longer than the last whole one took: the link has the
		// time, and output that comes on again waits no longer than that one would. A whole
		// one that took long because the reader slept says nothing of when it stopped.
		return true
	}
	wait := wholeWaitMost
	if s.backoff < 20 {
		wait = min(wait, wholeTimes*s.wholeTook<<(s.backoff-1))
	}
	return now.Sub(s.wholeDone) >= wait
}

// took is how long the last whole snapshot took to be taken, measured to have taken measured:
// no less than its size at the pace output is taken at, since buffers ahead may take it at
// once and the first write that waits after it come only when they have filled, and no more
// than a write may wait before the subscriber is dropped.
func (s *sub) took(measured time.Duration) time.Duration {
	if s.pace > 0 {
		measured = max(measured, time.Duration(float64(s.wholeSize)/s.pace*float64(time.Second)))
	}
	return min(measured, writeTimeout)
}

// wantsScreen says whether s, owed a snapshot, is to be sent the screen alone: it has a screen
// drawn, and is not owed the whole, or there was no room for the whole, or none may be made for
// longer than the whole would come after the screen. One that has the screen as it stood before
// a string is sent the whole once the string has ended, as the first was.
func (s *sub) wantsScreen(now time.Time) bool {
	return !s.held && (s.short || s.synced && !s.whole || s.t.nextWhole[s.class()].Sub(now) > keptUp)
}

// refusedWhole has s, for whose whole snapshot there was no room, given the screen alone.
func (s *sub) refusedWhole() { s.short, s.whole = true, false }

// screenAlone is a screen that can describe its screen without the scrollback, for whoever has
// the turn.
type screenAlone interface{ ComposedScreen() []byte }

// class is whose a subscription is, for the snapshots it holds: the owner's, or a guest's.
type class int

const (
	owners class = iota
	guests
)

func (s *sub) class() class {
	if s.guest {
		return guests
	}
	return owners
}

// hold gives s the snapshot sh, with t.mu held, and is the only way a subscriber comes to have
// one. A subscriber that has one on its way is not given another: false; except the
// terminal's last (last), which follows the one on its way. Nor is one whose class has no
// room for sh, where no other subscriber of its class holds it already (see admit).
func (s *sub) hold(sh *shot, last bool) bool {
	if s.shot != nil && (!last || s.then != nil || s.shot == sh) {
		return false
	}
	c := s.class()
	if sh.refs[c] == 0 && !s.t.srv.admit(s.t, c, sh.size, last, sh.screen) {
		if !sh.screen {
			s.refusedWhole()
		}
		return false
	}
	sh.refs[c]++
	if s.shot != nil {
		s.then = sh
	} else {
		s.shot, s.shotAt, s.snapBytes = sh, 0, sh.size
	}
	return true
}

// letGo lets go of the snapshot s has, whatever is left of it to send, with t.mu held, and
// puts the one that follows it in its place. It is the only way a subscriber stops having
// one: what hold counted, this gives back.
func (s *sub) letGo() {
	sh, t := s.shot, s.t
	if sh == nil {
		return
	}
	s.shot, s.shotAt, s.snapBytes = nil, 0, 0
	if s.then != nil {
		s.shot, s.snapBytes, s.then = s.then, s.then.size, nil
	}
	c := s.class()
	if sh.refs[c]--; sh.refs[c] == 0 {
		t.srv.unadmit(t, c, sh.size, sh.screen)
		if sh.refs == [2]int{} && t.last == sh {
			t.last = nil
		}
	}
}

// count keeps the terminal's account of the output that waits; the machine's is the server's.
func (s *sub) count(n int64) {
	t := s.t
	t.queued += n
	if s.view {
		t.viewQueued += n
	}
	if n > 0 {
		t.srv.notePeakOfTerm(t.queued)
	}
}

// enqueue adds a frame whose bytes the machine's count already holds.
func (s *sub) enqueue(f []byte) {
	s.q = append(s.q, f)
	s.queued += int64(len(f))
	s.count(int64(len(f)))
	s.poke()
}

func (s *sub) poke() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// drop frees the output that waits for s. A snapshot on its way stays.
func (s *sub) drop() {
	keep, kept := s.answers()
	s.count(-(s.queued - kept))
	s.t.srv.charge(-(s.queued - kept))
	s.q, s.queued = keep, kept
}

// A subscriber that cannot be given what comes next loses what waits for it and is owed a
// snapshot: its memory is freed now, and nothing the shell wrote is lost, because the screen
// has it.
func (s *sub) fallBehind() {
	s.drop()
	if s.rows != nil {
		// Frames are made of the screen as it stands: nothing is owed.
		return
	}
	s.stale, s.staleSince, s.held = true, time.Now(), false
	s.poke()
}

// dropViewer makes the viewer with the most waiting fall behind; false when none has any.
func (t *term) dropViewer() bool {
	var most *sub
	for s := range t.subs {
		if s.view && !s.gone && s.droppable() > 0 && (most == nil || s.droppable() > most.droppable()) {
			most = s
		}
	}
	if most == nil {
		return false
	}
	most.fallBehind()
	return true
}

// room finds a place for n more bytes waiting for s. A viewer has only the viewers' part of
// each bound. A typist has all of it, and when that is full, viewers fall behind to make room.
func (t *term) room(s *sub, n int64) bool {
	lim := t.srv.lim
	if s.queued+n > lim.SubQueue {
		return false
	}
	if s.view {
		return t.viewQueued+n <= lim.viewersOfTerminal() && t.queued+n <= lim.TerminalQueue && t.srv.reserve(n, true)
	}
	for t.queued+n > lim.TerminalQueue {
		if !t.dropViewer() {
			return false
		}
	}
	for !t.srv.reserve(n, false) {
		if !t.dropViewer() {
			return false
		}
	}
	return true
}

// offer queues f for s. Output past the lag budget makes s fall behind instead; a copy never
// does, so a subscriber that is not behind is never made to lose one.
func (t *term) offer(s *sub, f []byte, copy bool) {
	if s.stale || s.gone || s.last {
		return
	}
	if !copy && s.queued+int64(len(f)) > s.lag() {
		s.fallBehind()
		return
	}
	if !t.room(s, int64(len(f))) {
		if !s.view && s.queued+int64(len(f)) <= t.srv.lim.SubQueue {
			t.srv.crowdedOut.Add(1)
		}
		s.fallBehind()
		return
	}
	s.enqueue(f)
}

// The reader's loop: the shell's output goes to the screen first and to the subscribers after,
// so a snapshot always holds everything a subscriber was not sent.
func (t *term) read() {
	defer close(t.readDone)
	buf := make([]byte, readChunk)
	for {
		n, err := t.pty.Read(buf)
		if n > 0 {
			t.feeding.Store(true)
			t.feed(buf[:n])
			t.feeding.Store(false)
		}
		if err != nil {
			return
		}
	}
}

// snapping returns with scrMu held and the terminal's turn to have a snapshot made, where its
// screen makes them a few at a time among all terminals'; done gives the turn up. held says
// that the caller holds scrMu already.
//
// Neither is ever waited for while the other is held. A turn kept while waiting for scrMu
// would be kept for as long as the terminal's program can hold its reader in the screen, and
// two such would leave no other terminal a snapshot; scrMu kept while waiting for a turn would
// stop this terminal's reader for as long as other terminals' snapshots take. So one is
// waited for with nothing held and the other then taken only if it is free at once, in turn.
// scrMu is tried first: a mutex is handed to whoever has waited for it, so one section of the
// reader's is the most that wait takes, and a turn is then free unless the holder is making
// as many snapshots as it may at that moment. When it is, the wait is for a turn, which is
// given in the order asked for, and scrMu is free then unless the reader is in the screen at
// that moment. Nothing bounds how often both can miss while the terminal floods and the
// holder's turns are all in use; each round waits for one of the two, so none spins, and what
// is missed is a later snapshot for this subscriber alone.
func (t *term) snapping(held bool) (done func()) {
	for {
		if !held {
			t.scrMu.Lock()
		}
		held = false
		q := t.turns()
		if q == nil {
			return func() {}
		}
		if done, ok := q.TryTurn(); ok {
			return done
		}
		t.scrMu.Unlock()
		done = q.Turn()
		if t.scrMu.TryLock() {
			return done
		}
		done()
	}
}

// turns is the terminal's screen where its snapshots are made in turn with others', or nil.
func (t *term) turns() turns {
	t.mu.Lock()
	defer t.mu.Unlock()
	q, _ := t.scr.(turns)
	return q
}

// call asks fn of the terminal's screen, with scrMu held and mu not. A screen that panics ends
// its own terminal and no other: false, and the terminal is lost.
func (t *term) call(fn func(Screen)) (ok bool) {
	t.mu.Lock()
	scr := t.scr
	t.mu.Unlock()
	if scr == nil {
		return false
	}
	defer func() {
		if recover() != nil {
			ok = false
			t.mu.Lock()
			after := t.fail()
			t.mu.Unlock()
			after()
		}
	}()
	fn(scr)
	return true
}

// fail ends a terminal whose screen can no longer be trusted, with both locks held. What the
// screen panicked with may hold what the terminal showed, so none of it is logged. after is
// for the caller to run once it has let go of mu: closing a screen can wait for another
// terminal that is cutting this one's scrollback, and a log can wait for whatever reads it,
// and neither may keep a status, a list, an attach or a typist's key waiting. It may still
// run with scrMu held, where only this terminal's reader, resizes and snapshots wait.
func (t *term) fail() (after func()) {
	if t.lost {
		return func() {}
	}
	scr := t.scr
	after = func() {
		t.srv.logf("holder: %s: its screen failed; the terminal is lost", t.id)
		if scr != nil {
			// Whatever it still holds outside the holder's own memory is given back.
			func() {
				defer func() { _ = recover() }()
				scr.Close()
			}()
		}
	}
	t.scr, t.tail, t.lost = nil, nil, true
	bye := jsonFrame(msgErr, errf(CodeInternal, "the terminal is lost"))
	for s := range t.subs {
		if s.last {
			continue
		}
		s.drop()
		t.srv.charge(int64(len(bye)))
		s.enqueue(bye)
		s.stale, s.last = false, true
	}
	go t.kill()
	return after
}

// faulted looks at what the screen said of itself after a call, with both locks held: every
// call into a screen is followed by one. A screen that cannot go on ends the terminal: false.
// One that was begun again empty no longer holds what the subscribers were sent, so each of
// them is owed a snapshot before anything more, at once and in place of whatever was on its
// way. What the fault says may hold what the terminal showed, so it is not logged. after is
// for the caller to run once it has let go of mu, as fail's is.
func (t *term) faulted(err error) (ok bool, after func()) {
	if t.scr == nil {
		return false, func() {}
	}
	if err == nil || err == t.fault {
		return true, func() {}
	}
	t.fault = err
	if errors.Is(err, screen.ErrEnded) {
		return false, t.fail()
	}
	after = func() { t.srv.logf("holder: %s: its screen failed and was begun again empty", t.id) }
	t.srv.restarts.Add(1)
	for s := range t.subs {
		if s.last || s.gone {
			continue
		}
		// One on its way is sent to its end, so that the next begins after it, never inside
		// it: it is owed the next all the same.
		s.fallBehind()
		// Not the time of its last snapshot set back: a piece of that one may still be on its
		// way out, and its end would be taken for the end of a snapshot of this screen.
		s.synced = false
	}
	// No snapshot made before describes the screen as it now is, and the next is owed at once.
	t.last, t.nextWhole, t.nextScreen = nil, [2]time.Time{}, [2]time.Time{}
	return true, after
}

// outFrames is p as output frames, none longer than a frame may be: a screen may hand on more
// at once than it was written.
func outFrames(p []byte) [][]byte {
	var fs [][]byte
	for len(p) > 0 {
		n := min(len(p), MaxFrame)
		fs = append(fs, frame(msgOutput, p[:n]))
		p = p[n:]
	}
	return fs
}

// feed gives the screen what the shell wrote and the subscribers what the screen hands on of
// it. The screen is written outside mu, and its answers to the program's queries go to the
// shell before any subscriber is looked at: an answer waits for no one's connection.
func (t *term) feed(p []byte) {
	t.scrMu.Lock()
	defer t.scrMu.Unlock()
	t.takeColours()
	var (
		e     screen.Effects
		out   []byte
		g     uint64
		fault error
	)
	if !t.call(func(scr Screen) {
		out, g = scr.Write(p)
		e = scr.Effects()
		fault = scr.Fault()
	}) {
		return
	}
	t.mu.Lock()
	ok, after := t.faulted(fault)
	t.mu.Unlock()
	after()
	if !ok {
		return
	}
	if len(e.Reply) > 0 {
		// Not waited for: a program that floods and reads nothing must not stop its own reader.
		t.typed(e.Reply, nil)
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	// Only what the screen hands on goes further, never what the program wrote.
	t.total += uint64(len(out))
	t.lastFeed = time.Now()
	t.ground = min(max(g, t.ground), t.total)
	// A screen that was begun again stands at or past the place it began again at, which is
	// past where the tail starts: the tail is cut to it like any other.
	t.tail = append(t.tail, out...)
	if d := t.ground - t.tailStart; t.ground > t.tailStart {
		t.tail = append(t.tail[:0], t.tail[d:]...)
		t.tailStart = t.ground
	}
	if len(t.tail) > tailMax {
		// A string that has gone on this long: nothing is kept of it, and the place before
		// it can no longer be followed by its start.
		t.tail, t.tailStart = t.tail[:0], t.total
	}
	if e.Title != nil {
		t.title = clip(*e.Title)
	}
	if e.Status != nil {
		t.status = clip(*e.Status)
	}
	fs := outFrames(out)
	copies := t.copyFrames(e.Clipboard)
	bell := t.rang(e.Bells)
	// Typists first: what they need, viewers make room for.
	for _, view := range []bool{false, true} {
		for s := range t.subs {
			if s.view != view {
				continue
			}
			if s.rows != nil {
				// A frame may be due: the screen has the output.
				s.poke()
				if bell {
					s.ring()
				}
			} else if s.stale {
				s.poke() // a snapshot may be possible now
				continue
			}
			for _, f := range fs {
				if s.rows != nil {
					break
				}
				t.offer(s, f, false)
			}
			if view {
				continue
			}
			// A program's copy is for whoever may type, after the output it came in. A viewer
			// is never told of one, and a typist that is owed a snapshot is not either: a
			// copy is no part of the screen, and is not kept for later.
			for _, f := range copies {
				t.offer(s, f, true)
			}
		}
	}
}

// copyFrames is the program's copies as frames for its typists, no more of them than
// copyBurst in a copyWindow: the rest are dropped, as the oldest of one read's already were.
func (t *term) copyFrames(texts [][]byte) [][]byte {
	if len(texts) == 0 {
		return nil
	}
	if now := time.Now(); now.Sub(t.copyAt) >= copyWindow {
		t.copyAt, t.copies, t.tooLong = now, 0, false
	}
	var fs [][]byte
	for _, text := range texts {
		if len(text) == 0 {
			// Word of a copy too long to take: one in a copyWindow, and nothing of what
			// real copies are allowed.
			if !t.tooLong {
				t.tooLong = true
				fs = append(fs, frame(msgCopy, text))
			}
			continue
		}
		if t.copies >= copyBurst || len(text) > MaxFrame {
			continue
		}
		t.copies++
		fs = append(fs, frame(msgCopy, text))
	}
	return fs
}

func clip(s string) string {
	if len(s) > labelMax {
		return s[:labelMax]
	}
	return s
}

// due says whether s, owed a snapshot, may be given one now. With the tail lost, the program
// is in a string too long to keep: s waits GroundWait for its end and is then given the screen
// as it stood before the string, once. A subscriber that keeps falling behind costs a
// snapshot, for whose making the reader waits, each time: no more often than ResyncGap while
// the program writes, and at once when it has stopped, so that what is left on the screen is
// drawn without a wait.
func (t *term) due(s *sub, now time.Time, lost bool) bool {
	lim := t.srv.lim
	if lost && (s.held || now.Sub(s.staleSince) < lim.GroundWait) {
		return false
	}
	if s.guest {
		// A guest's share of the holder's time is far smaller than the owner's.
		return !s.synced || now.Sub(s.lastSnap) >= max(lim.ResyncGap, guestResyncGap)
	}
	return !s.synced || now.Sub(s.lastSnap) >= lim.ResyncGap || t.stopped(now)
}

// stopped says, under mu, whether the program has written nothing for dryWait. A screen that
// took nothing for that long may have been kept from it, by a snapshot being made or a busy
// machine, while output waits in the reader's hand or in the terminal.
func (t *term) stopped(now time.Time) bool {
	return now.Sub(t.lastFeed) >= dryWait && !unread(t.pty) && !t.feeding.Load()
}

// unread says whether output waits in pty.
func unread(pty *os.File) bool {
	c, err := pty.SyscallConn()
	if err != nil {
		return false
	}
	fds := []unix.PollFd{{Events: unix.POLLIN}}
	_ = c.Control(func(fd uintptr) {
		fds[0].Fd = int32(fd)
		_, _ = unix.Poll(fds, 0)
	})
	return fds[0].Revents&unix.POLLIN != 0
}

// mayCut says, under mu, whether a snapshot would be given s now. One that is on its way to
// another subscriber and still describes the terminal as it is is given at no cost. Making a
// new one keeps the reader waiting and costs the holder the time it takes, so a terminal has
// one made for the owner's subscribers no sooner than composeShare times as long as their last
// of its kind, whole or the screen alone, took after it, and for guests' likewise, apart: a subscriber, or a guest who attaches again
// and again, cannot have the holder doing little else, and nothing a guest does puts the
// owner's next snapshot off. Viewers, who may come and go as they like, are made one no more
// often than ViewerSnapshotGap, the owner's and guests' apart. A typist's is made when the
// typist is due it.
func (t *term) mayCut(s *sub, now time.Time) bool {
	if t.scr == nil || !t.due(s, now, t.ground < t.tailStart) {
		return false
	}
	if t.reusable(s, now, false) != nil {
		return true
	}
	c := s.class()
	next := t.nextWhole[c]
	if t.screenFor(s, now) {
		next = t.nextScreen[c]
	}
	if now.Before(next) {
		return false
	}
	return !s.view || now.Sub(t.viewSnap[c]) >= t.srv.lim.ViewerSnapshotGap
}

// composeShare: a terminal's snapshots of one kind take at most one part in composeShare+1 of
// the time, for each class of subscriber.
const composeShare = 3

// screenFor says, with mu held, whether the snapshot made for s now would be the screen alone.
func (t *term) screenFor(s *sub, now time.Time) bool {
	_, can := t.scr.(screenAlone)
	return can && s.wantsScreen(now) && t.ground >= t.tailStart
}

// reusable is the last snapshot made when some subscriber still has it and nothing it says
// has changed since, with mu held: the offset, the output after it, the size, and with them
// the title and status, which change only with the output. At the shell's exit (last), not one
// that holds the screen as it stood before a string: the last snapshot comes with its stream.
// The screen alone is given only to one that is to be sent no more, and to one there was no
// room for the whole for, a whole one only where its class has it already.
func (t *term) reusable(s *sub, now time.Time, last bool) *shot {
	sh := t.last
	if sh == nil || sh.total != t.total || sh.cols != t.cols || sh.rows != t.rows || last && sh.alone {
		return nil
	}
	if sh.screen && (last || !s.wantsScreen(now)) || !sh.screen && !last && s.short && sh.refs[s.class()] == 0 {
		return nil
	}
	return sh
}

// snapHead is the frame a snapshot of n bytes opens with, with mu held.
func (t *term) snapHead(n int, alone bool) []byte {
	return jsonFrame(msgSnap, snapMsg{Cols: t.cols, Rows: t.rows, Offset: t.ground, Bytes: n, Title: t.title, Status: t.status, Held: alone})
}

// guess is what the next snapshot is taken to need, with mu held: what the last whole one took,
// or the last of the screen alone while the screen is as it was. A screen that has changed is
// made to know its size, no more often than any other (see mayCut).
func (t *term) guess(screen bool) int64 {
	size := t.snapSize
	if screen {
		size = 0
		if t.screenAt == t.total && t.screenCols == t.cols && t.screenRows == t.rows {
			size = t.screenSize
		}
	}
	return int64(len(t.snapHead(0, false))) + 16 + size + int64(t.total-max(t.ground, t.tailStart))
}

// give hands sh to s, and to every other subscriber owed a snapshot and due one, with mu held;
// at the shell's exit (last), to every other owed one, after the one it has on its way. Each
// is given it only if hold allows.
// False when s was not given it.
func (t *term) give(s *sub, sh *shot, now time.Time, last bool) bool {
	lost := t.ground < t.tailStart
	one := func(to *sub) bool {
		if !to.hold(sh, last) {
			return false
		}
		if to.synced {
			t.srv.resyncs.Add(1)
		}
		to.synced, to.lastSnap = true, now
		if sh.screen && !to.screenOnly {
			// Behind again: soon after a whole one, it waits longer for the next.
			if !to.wholeDone.IsZero() && now.Sub(to.wholeDone) < wholeReset {
				to.backoff++
			} else {
				to.backoff = 0
			}
		}
		to.screenOnly, to.short, to.whole = sh.screen, false, false
		if sh.alone {
			to.held = true
		} else {
			to.stale, to.held = false, false
		}
		to.poke()
		return true
	}
	given := one(s)
	for o := range t.subs {
		if o != s && o.stale && !o.gone && !o.last && (!sh.screen || o.wantsScreen(now)) && (last && o.then == nil || o.shot == nil && t.due(o, now, lost)) {
			one(o)
		}
	}
	if sh.refs != [2]int{} {
		t.last = sh
	}
	return given
}

// cut gives s a snapshot and, from the snapshot's offset, everything after it. The caller
// has the terminal's turn (see snapping) and holds scrMu, and so does the reader for as long as
// output is on its way from the screen to the subscribers: no byte falls between the snapshot
// and the stream, and none comes twice.
//
// The snapshot itself is made without mu, which is what a status, an attach and a typist's
// key need: making one can take long. The wait for other terminals' snapshots is over before
// scrMu is taken, so the terminal's reader waits only while its own is made. Everything
// the snapshot must agree with (the offset, the bytes after it, the size, the title) changes
// only under scrMu, so it is read after the snapshot is there and is still the screen's.
//
// A subscriber is never sent bytes from the middle of a sequence. When the program is in a
// string too long to be kept, s is given the snapshot alone and told so: the screen as it
// stood before the string. It stays owed a snapshot, and gets it, with the stream, once the
// string has ended; if it never ends, what s has says that the screen is held.
//
// No snapshot, where the screen has none to give, is never sent as an empty one: s stays owed
// one and is given the next that can be made, or the word that the terminal is lost.
//
// last: the shell has exited, and this is the terminal's last snapshot, made whenever s is
// owed one and given to everyone owed one, after any it has on its way.
func (t *term) cut(s *sub, last bool) bool {
	t.mu.Lock()
	now := time.Now()
	if t.scr == nil || s.gone || s.last || !s.stale || s.then != nil || (!last && (s.shot != nil || !t.mayCut(s, now))) {
		t.mu.Unlock()
		return false
	}
	if sh := t.reusable(s, now, last); sh != nil {
		given := t.give(s, sh, now, last)
		t.mu.Unlock()
		return given
	}
	c := s.class()
	screenOnly := !last && t.screenFor(s, now)
	// Room for what the last one took is had before this one is made: one there would be no
	// room for is not made.
	guess := t.guess(screenOnly)
	if !t.srv.admit(t, c, guess, last, screenOnly) {
		if !screenOnly {
			s.refusedWhole()
		}
		t.mu.Unlock()
		return false
	}
	t.mu.Unlock()

	began := time.Now()
	var snap []byte
	var fault error
	made := t.call(func(scr Screen) {
		if q, ok := scr.(screenAlone); ok && screenOnly {
			snap = q.ComposedScreen()
		} else if q, ok := scr.(turns); ok {
			snap = q.Composed()
		} else {
			snap = scr.Snapshot()
		}
		fault = scr.Fault()
	})

	after := func() {}
	defer func() { after() }()
	t.mu.Lock()
	defer t.mu.Unlock()
	// The guess is given back before the snapshot is counted at its own size (in give), so
	// that the snapshot is counted by the same rule as the guess was.
	t.srv.unadmit(t, c, guess, screenOnly)
	now = time.Now()
	next := &t.nextWhole[c]
	if screenOnly {
		next = &t.nextScreen[c]
	}
	*next = now.Add(composeShare * now.Sub(began))
	ok, before := made, t.fault
	if made {
		ok, after = t.faulted(fault)
	}
	if !ok || t.fault != before || snap == nil || s.gone {
		// The screen failed in making it, or had none to give: nothing is sent, and every
		// subscriber it failed for, this one too, is owed the next.
		return false
	}
	var rest []byte
	lost := t.ground < t.tailStart
	if !lost {
		rest = t.tail[t.ground-t.tailStart:]
	}
	// At the shell's exit the tail may be lost for good: the last snapshot goes alone.
	alone := lost && !last
	if s.view && !last {
		t.viewSnap[c] = now
		t.srv.viewSnaps.Add(1)
	}
	sh := &shot{frames: [][]byte{t.snapHead(len(snap), alone)}, total: t.total, cols: t.cols, rows: t.rows, alone: alone, screen: screenOnly}
	sh.size = int64(len(sh.frames[0]))
	for len(snap) > 0 {
		n := pieceOf(snap)
		sh.frames = append(sh.frames, frame(msgSnapData, snap[:n]))
		sh.size += int64(n) + 5
		snap = snap[n:]
	}
	for _, f := range outFrames(rest) {
		sh.frames = append(sh.frames, f)
		sh.size += int64(len(f))
	}
	if text := sh.size - int64(len(sh.frames[0])) - int64(len(rest)); screenOnly {
		t.screenSize, t.screenAt, t.screenCols, t.screenRows = text, t.total, t.cols, t.rows
	} else {
		t.snapSize = text
	}
	// One larger than the guess that there is no room for is given to no one: the next try
	// knows its size.
	return t.give(s, sh, now, last)
}

// pieceOf is how much of a snapshot's text goes in its next piece: at most SnapshotPiece
// bytes, and not the first bytes of a character whose last are left for the piece after.
func pieceOf(text []byte) int {
	n := min(len(text), SnapshotPiece)
	if n == len(text) {
		return n
	}
	for back := 0; back < utf8.UTFMax && n-back > 1; back++ {
		if utf8.RuneStart(text[n-back]) {
			return n - back
		}
	}
	return n
}

// run writes to s until it goes. A peer that has gone ends the subscription, but not what it
// had already sent: the keys typed right before a tab is closed are read to their end by the
// connection's reader, which then closes it.
func (s *sub) run() {
	read := false
	defer func() {
		if !read {
			s.close()
		}
	}()
	t := s.t
	for {
		t.mu.Lock()
		if s.gone {
			t.mu.Unlock()
			return
		}
		if now := time.Now(); s.shot == nil && len(s.q) == 0 && s.stale && !s.last && t.mayCut(s, now) {
			if sh := t.reusable(s, now, false); sh != nil {
				// One on its way to another: no turn, no screen, nothing to wait for.
				t.give(s, sh, now, false)
			} else {
				t.mu.Unlock()
				done := t.snapping(false)
				t.cut(s, false)
				t.scrMu.Unlock()
				done()
				t.mu.Lock()
				if s.gone {
					t.mu.Unlock()
					return
				}
			}
		}
		var f []byte
		switch {
		case s.taken > 0:
			// Ahead of everything, and kept apart from the output that may be dropped: a typist
			// that was never told would wait with its next input for ever.
			f = jsonFrame(msgTaken, takenMsg{Bytes: s.taken})
			s.taken = 0
		case s.shot != nil:
			if s.shotAt == 0 && !s.shot.screen {
				s.wholeBegan = time.Now()
			}
			f = s.shot.frames[s.shotAt]
			s.shotAt++
			s.snapBytes -= int64(len(f))
			s.writing, s.writingSnap, s.writingShot = int64(len(f)), true, s.shot
		case len(s.q) > 0:
			f, s.q[0] = s.q[0], nil
			s.q = s.q[1:]
			s.queued -= int64(len(f))
			s.writing, s.writingSnap = int64(len(f)), false
		case s.rows != nil && !s.last:
			t.mu.Unlock()
			p, wait := s.rowsNext(false)
			if p != nil {
				_ = s.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
				if _, err := s.conn.Write(p); err != nil {
					return
				}
				continue
			}
			var retry <-chan time.Time
			if wait > 0 {
				retry = time.After(wait)
			}
			select {
			case <-s.wake:
			case <-retry:
			}
			continue
		default:
			if s.wholeDue(time.Now()) && t.srv.room(t, s.class(), t.guess(false)) {
				// Sent the screen alone while it was behind, it has kept up since: what it
				// skipped of the scrollback comes now, with the whole. Without room it stays
				// live: one that is owed the whole is sent nothing else until it has it.
				s.whole = true
				s.fallBehind()
				t.mu.Unlock()
				continue
			}
			last, stale, held, screenOnly := s.last, s.stale, s.held, s.screenOnly
			t.mu.Unlock()
			if last {
				return
			}
			// Memory another terminal frees, and time passing, wake nobody here.
			var retry <-chan time.Time
			if stale && held {
				retry = time.After(heldRetry)
			} else if stale {
				retry = time.After(staleRetry)
			} else if screenOnly {
				retry = time.After(keptUp / 4)
			}
			select {
			case <-s.wake:
			case <-retry:
			}
			continue
		}
		t.mu.Unlock()
		_ = s.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
		began := time.Now()
		_, err := s.conn.Write(f)
		took := time.Since(began)
		t.mu.Lock()
		s.wholeIdle += began.Sub(s.wroteLast)
		s.wroteLast = began.Add(took)
		if !s.writingSnap {
			// Output alone measures the pace: a snapshot may be taken by buffers ahead, or by a
			// reader that takes it whole at once, faster than what is live.
			s.drained(len(f), took)
		}
		sh := s.writingShot
		if s.release() {
			s.lastSnap = time.Now()
			if sh != nil && !sh.screen {
				s.wholeDone, s.wholeSize, s.wholeOpen = s.lastSnap, sh.size, true
				s.wholeTook = s.took(s.lastSnap.Sub(s.wholeBegan))
				s.wholeIdle = 0
			}
		} else if s.wholeOpen {
			// How long the whole one took to be taken: until the connection had room again
			// after it. Buffers ahead may take it at once, and the first write after it that
			// waits, waits for it to be taken. One that waits long after says nothing of it,
			// and nor does the time in which there was nothing to write.
			if now := time.Now(); now.Sub(s.wholeDone) > wholeOpenFor {
				s.wholeOpen = false
			} else if took >= blocked {
				s.wholeDone, s.wholeOpen = now, false
				s.wholeTook = s.took(now.Sub(s.wholeBegan) - s.wholeIdle)
			}
		}
		t.mu.Unlock()
		if err != nil {
			if !s.view && (errors.Is(err, syscall.EPIPE) || errors.Is(err, syscall.ECONNRESET)) {
				read = s.conn.SetReadDeadline(time.Now().Add(lastKeysWait)) == nil
				s.detach()
			}
			return
		}
	}
}

// release is done with the frame that was being written: output gives its bytes back, and the
// last frame of a snapshot lets go of it. True when that is what it was.
func (s *sub) release() (ended bool) {
	if s.writing == 0 {
		return false
	}
	if !s.writingSnap {
		s.count(-s.writing)
		s.t.srv.charge(-s.writing)
	} else if sh := s.shot; sh != nil && sh == s.writingShot && s.shotAt == len(sh.frames) {
		s.letGo()
		ended = true
	}
	s.writing, s.writingShot = 0, nil
	return ended
}

func (s *sub) close() {
	s.detach()
	_ = s.conn.Close()
	s.poke()
}

// detach takes s from the terminal's subscribers: it is owed nothing more.
func (s *sub) detach() {
	t := s.t
	t.mu.Lock()
	if !s.gone {
		s.gone = true
		s.drop()
		for s.shot != nil {
			s.letGo()
		}
		delete(t.subs, s)
		t.leftUse(s)
	}
	t.mu.Unlock()
}

// subscribe adds a subscriber. as, when not nil, makes it what it is before any other can
// see it: one of frames is never owed a snapshot, not even by an exit that comes at once.
func (t *term) subscribe(conn net.Conn, view, guest bool, as func(*sub)) (*sub, *Error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.scr == nil {
		return nil, errf(CodeNotFound, "the terminal has ended")
	}
	viewers := 0
	for s := range t.subs {
		if s.view {
			viewers++
		}
	}
	// The last place is a typist's: viewers alone cannot keep the typist out.
	if len(t.subs) >= t.srv.lim.Subscribers || (view && viewers >= t.srv.lim.Subscribers-1) {
		return nil, errf(CodeExhausted, "the terminal has %d subscribers", len(t.subs))
	}
	s := &sub{t: t, conn: conn, view: view, guest: guest, stale: true, staleSince: time.Now(), wake: make(chan struct{}, 1)}
	if as != nil {
		as(s)
	}
	t.subs[s] = struct{}{}
	return s, nil
}

// typed queues p as input for the shell and never waits, so that a typist's connection is
// always read and its signal or resize never waits behind input. Nothing of a typist's input
// is dropped: the typist is told what the terminal has taken, and sends no more than
// InputWindow ahead of that. False when it did, which ends its connection. A screen's answer,
// from nil, is dropped when too many wait.
func (t *term) typed(p []byte, from *sub) bool {
	select {
	case <-t.done:
		return true
	default:
	}
	t.inMu.Lock()
	defer t.inMu.Unlock()
	if from == nil {
		if t.replies+len(p) > replyMax {
			return true
		}
		t.replies += len(p)
	} else {
		if from.inWaiting+len(p) > InputWindow {
			return false
		}
		from.inWaiting += len(p)
	}
	t.inQ = append(t.inQ, input{p: p, from: from})
	select {
	case t.inWake <- struct{}{}:
	default:
	}
	return true
}

func (t *term) write() {
	for {
		t.inMu.Lock()
		var in input
		if len(t.inQ) > 0 {
			in, t.inQ[0] = t.inQ[0], input{}
			t.inQ = t.inQ[1:]
		}
		t.inMu.Unlock()
		if in.p == nil {
			select {
			case <-t.inWake:
				continue
			case <-t.done:
				return
			}
		}
		_, err := t.pty.Write(in.p)
		t.inMu.Lock()
		if in.from == nil {
			t.replies -= len(in.p)
		} else {
			in.from.inWaiting -= len(in.p)
		}
		t.inMu.Unlock()
		if err != nil {
			return
		}
		if in.from != nil {
			t.mu.Lock()
			in.from.taken += len(in.p)
			in.from.poke()
			t.mu.Unlock()
		}
	}
}

func clampSize(v uint16) uint16 { return min(max(v, 2), 1000) }

// sizeAsk is a size asked for and every typist that asked since the last one was looked at.
type sizeAsk struct {
	cols, rows uint16
	from       []*sub
}

// resize asks for a size and waits for nothing: the screen may be busy with a snapshot, and
// the typist's keys and signals come in on the connection that asked. The last size asked
// for is the one that is tried; a size asked for before it and not yet tried is not.
func (t *term) resize(cols, rows uint16, from *sub) {
	cols, rows = clampSize(cols), clampSize(rows)
	t.mu.Lock()
	if t.scr == nil || !t.running {
		// Nobody is told of a size not taken here, so the log is where it is seen; the terminal
		// does not wait for whoever reads it.
		why := "it has no screen"
		if !t.running {
			why = "it is not running"
		}
		t.mu.Unlock()
		t.srv.logf("holder: %s: a resize to %dx%d is not taken: %s", t.id, cols, rows, why)
		return
	}
	defer t.mu.Unlock()
	if t.sizeAsk == nil {
		t.sizeAsk = &sizeAsk{}
	}
	a := t.sizeAsk
	a.cols, a.rows = cols, rows
	if !slices.Contains(a.from, from) {
		a.from = append(a.from, from)
	}
	if !t.sizing {
		t.sizing = true
		go t.size()
	}
}

func (t *term) size() {
	for {
		t.scrMu.Lock()
		t.mu.Lock()
		a := t.sizeAsk
		t.sizeAsk = nil
		if a == nil || t.scr == nil || !t.running {
			t.sizing = false
			t.mu.Unlock()
			t.scrMu.Unlock()
			return
		}
		cols, rows := t.cols, t.rows
		t.mu.Unlock()
		t.sized(a, cols, rows)
		t.scrMu.Unlock()
	}
}

// sized changes the size of the screen and of the program's terminal together, with scrMu
// held. A size the screen refuses, having no memory for it, or the terminal, leaves both as
// they were, and the typists that asked are told the size that was kept. When the terminal
// refuses the size and the screen will not take the old one back, the screen's is the
// terminal's size from then on, for everyone: it is the size every snapshot has.
//
// A screen that failed in the middle and began again took the size: its subscribers are owed
// a snapshot, which carries it.
func (t *term) sized(a *sizeAsk, wasCols, wasRows uint16) {
	kept := func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		f := jsonFrame(msgSize, sizeMsg{Cols: t.cols, Rows: t.rows})
		for _, s := range a.from {
			t.offer(s, f, false)
		}
	}
	if a.cols == wasCols && a.rows == wasRows {
		// Nothing to do, unless one of them asked for another size that was never tried.
		if len(a.from) > 1 {
			kept()
		}
		return
	}
	ask := func(cols, rows uint16) (err error, alive bool) {
		var fault error
		if !t.call(func(scr Screen) {
			err = scr.Resize(cols, rows)
			fault = scr.Fault()
		}) {
			return nil, false
		}
		t.mu.Lock()
		ok, after := t.faulted(fault)
		t.mu.Unlock()
		after()
		return err, ok
	}
	err, alive := ask(a.cols, a.rows)
	if !alive {
		return
	}
	if err == nil {
		if err = t.srv.setsize(t.pty, &unix.Winsize{Row: a.rows, Col: a.cols}); err != nil {
			back, alive := ask(wasCols, wasRows)
			if !alive {
				return
			}
			if back != nil {
				t.srv.logf("holder: %s: the terminal refused a size its screen then kept", t.id)
				err = nil
			}
		}
	}
	if err != nil {
		t.srv.logf("holder: %s: a resize to %dx%d is refused, %dx%d kept: %v", t.id, a.cols, a.rows, wasCols, wasRows, err)
		kept()
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.cols, t.rows = a.cols, a.rows
	for _, d := range resizeChecks {
		time.AfterFunc(d, func() { t.holdSize(a.cols, a.rows, wasCols, wasRows) })
	}
	f := jsonFrame(msgSize, sizeMsg{Cols: a.cols, Rows: a.rows})
	for s := range t.subs {
		t.offer(s, f, false)
	}
}

// When a size that was set is looked at again: at once for whoever watches, and later for a
// machine so busy that the shell was stopped between its two calls.
var resizeChecks = []time.Duration{50 * time.Millisecond, 250 * time.Millisecond, time.Second}

// holdSize sets a size again that the shell has undone. Readline, at every prompt, asks the
// kernel for the terminal's size and sets what it was told: a size set between the two calls is
// put back to the one before, and nobody hears of it. Only that is mended: the terminal at
// exactly the size it had before, while the holder has it at the one asked for. Any other size
// is the program's own doing.
func (t *term) holdSize(cols, rows, wasCols, wasRows uint16) {
	// No other size is set meanwhile.
	t.scrMu.Lock()
	defer t.scrMu.Unlock()
	t.mu.Lock()
	ours := t.running && t.cols == cols && t.rows == rows
	t.mu.Unlock()
	if !ours {
		return
	}
	if ws, err := getWinsize(t.pty); err != nil || ws.Col != wasCols || ws.Row != wasRows {
		return
	}
	if err := t.srv.setsize(t.pty, &unix.Winsize{Row: rows, Col: cols}); err != nil {
		t.srv.logf("holder: %s: the size %dx%d was undone and is refused now: %v", t.id, cols, rows, err)
	}
}

var signals = map[string]syscall.Signal{
	"HUP": syscall.SIGHUP, "INT": syscall.SIGINT, "QUIT": syscall.SIGQUIT,
	"TERM": syscall.SIGTERM, "KILL": syscall.SIGKILL,
}

// setWinsize sets the size of the program's terminal. Not by the number that
// Fd() gives: the terminal can end and the file be closed before that number is used, and
// the number is then nobody's, or another terminal's.
func setWinsize(f *os.File, ws *unix.Winsize) error {
	rc, err := f.SyscallConn()
	if err != nil {
		return err
	}
	var serr error
	if err := rc.Control(func(fd uintptr) {
		serr = unix.IoctlSetWinsize(int(fd), unix.TIOCSWINSZ, ws)
	}); err != nil {
		return err
	}
	return serr
}

// getWinsize is the size the program's terminal has in the kernel; by the file, as setWinsize.
func getWinsize(f *os.File) (ws *unix.Winsize, err error) {
	rc, err := f.SyscallConn()
	if err != nil {
		return nil, err
	}
	var gerr error
	if err := rc.Control(func(fd uintptr) { ws, gerr = unix.IoctlGetWinsize(int(fd), unix.TIOCGWINSZ) }); err != nil {
		return nil, err
	}
	return ws, gerr
}

// The terminal's foreground job, as the kernel names it; 0 when it does not.
func (t *term) foreground() int {
	// Not Fd(): it would make the file blocking, and a close could no longer end a read.
	pgrp := 0
	if rc, err := t.pty.SyscallConn(); err == nil {
		_ = rc.Control(func(fd uintptr) { pgrp, _ = unix.IoctlGetInt(int(fd), unix.TIOCGPGRP) })
	}
	if pgrp <= 1 {
		return 0
	}
	return pgrp
}

// To the terminal's foreground job, as the key would; the shell's own group when the kernel
// does not say which that is. Only while the shell is not collected: after that the terminal
// has no job, and the numbers may be another's.
func (t *term) signalTo(name string) *Error {
	sig, ok := signals[name]
	if !ok {
		return errf(CodeInvalid, "no such signal")
	}
	t.life.Lock()
	defer t.life.Unlock()
	if t.reaped {
		return nil
	}
	// Asked for and used in one breath: the group is named by nothing better than its number.
	pgrp := t.foreground()
	if pgrp == 0 {
		pgrp = t.pid
	}
	t.srv.procs.group(pgrp, sig)
	return nil
}

// folder is the folder the terminal's foreground job works in, or the shell's when that cannot
// be read. The job is named by its group's number, which is its leader's process ID; the
// leader may have exited and its number gone to a process of another session, so a process
// counts only while it is in the shell's session. Not while the shell is collected, or may be.
// front is the job's leader when the folder is its, and 0 when it is the shell's.
func (t *term) folder() (dir string, front int, ok bool) {
	t.life.Lock()
	defer t.life.Unlock()
	if t.reaped {
		return "", 0, false
	}
	for _, pid := range []int{t.foreground(), t.pid} {
		if pid <= 1 {
			continue
		}
		if dir, ok := workingDir(pid, t.pid); ok {
			if pid == t.pid {
				pid = 0
			}
			return dir, pid, true
		}
	}
	return "", 0, false
}

// has says whether process pid is in the shell's session, asked while the shell is not
// collected: afterwards its number may lead another session.
func (t *term) has(pid int) bool {
	t.life.Lock()
	defer t.life.Unlock()
	if t.reaped {
		return false
	}
	sid, err := unix.Getsid(pid)
	return err == nil && sid == t.pid
}

// sweep sends sigs to every process of the shell's session, and returns how many there are;
// not listed when the session cannot be listed, and then the signals go to the two process
// groups the kernel names, the shell's and the foreground job's. Not ours when the shell has
// been collected, or may have been: then nothing is the terminal's by its number, and nothing
// is signalled.
//
// The shell leads the session, so the session has the shell's process ID. The list is made
// first and believed only if, after it, with life held, the shell is still not collected: the
// number was the shell's for all of the list's making, so everything listed is the terminal's.
// The signals go out with life still held, and each process is looked at again for being the
// one that was listed just before it is signalled.
func (t *term) sweep(sigs ...syscall.Signal) (left int, listed, ours bool) {
	now, listed := t.srv.procs.list(t.pid)
	t.life.Lock()
	defer t.life.Unlock()
	if t.reaped {
		return 0, listed, false
	}
	if !listed {
		groups := []int{t.pid}
		if fg := t.foreground(); fg != 0 && fg != t.pid {
			groups = append(groups, fg)
		}
		for _, g := range groups {
			for _, sig := range sigs {
				t.srv.procs.group(g, sig)
			}
		}
		return 0, false, true
	}
	if len(sigs) > 0 {
		for _, p := range now {
			t.srv.procs.signal(p, t.pid, sigs...)
		}
	}
	return len(now), true, true
}

// kill ends everything that belongs to the terminal: every process of the shell's session is
// hung up and, if it stays, killed. An interactive shell puts each job in a process group of
// its own, so the shell's group alone would leave a job that ignores the hangup. The returned
// channel closes when that is done, and until then the shell is not collected, so its number
// names the session throughout.
//
// Where the shell's exit cannot be seen without collecting it, its number is given up, before
// this begins or in the middle of it, and from then on only the shell itself is ended, by the
// handle it was started with: that names it whatever becomes of the number.
//
// Not reached: a process that left the session (a daemon that called setsid), one the user
// may not signal (it runs as another user), and whatever a shell that exited by itself left
// running, because the session's number may by then be another session's.
func (t *term) kill() <-chan struct{} {
	t.life.Lock()
	if t.killed != nil {
		end := t.killed
		t.life.Unlock()
		return end
	}
	end := make(chan struct{})
	t.killed = end
	t.life.Unlock()
	if _, _, ours := t.sweep(syscall.SIGHUP, syscall.SIGCONT); !ours {
		_ = t.cmd.Process.Signal(syscall.SIGHUP)
	}
	_ = t.pty.Close()
	go func() {
		defer close(end)
		grace := time.Now().Add(killGrace)
		exited := false
		for stop := grace.Add(killGrace); time.Now().Before(stop); {
			if exited {
				time.Sleep(killTick)
			} else {
				select {
				case <-t.exited:
					exited = true
				case <-time.After(killTick):
				}
			}
			late := time.Now().After(grace)
			var sigs []syscall.Signal
			if late {
				sigs = []syscall.Signal{syscall.SIGKILL}
			}
			left, listed, ours := t.sweep(sigs...)
			if exited && (!ours || left == 0 || !listed) {
				return
			}
			if !ours {
				if late {
					_ = t.cmd.Process.Kill()
				}
				continue
			}
			if listed && left == 0 && late {
				// The shell runs and is not listed: it is still its group's leader.
				t.life.Lock()
				if !t.reaped {
					t.srv.procs.group(t.pid, syscall.SIGKILL)
				}
				t.life.Unlock()
			}
		}
	}()
	return end
}

// reap collects the shell. Its exit is learnt first without collecting it, and it is then
// collected with life held and never while the terminal is being ended: whoever holds life
// and finds reaped false can still name the shell, its session and its group by its number.
func (t *term) reap() error {
	if err := t.srv.procs.await(t.pid); err != nil {
		// The exit cannot be seen ahead of the collecting, so the number is given up now,
		// before it: what ends the terminal from here on names only the shell itself.
		t.srv.logf("holder: %s: waiting for the shell without collecting it: %v", t.id, err)
		t.life.Lock()
		t.reaped = true
		t.life.Unlock()
		err := t.cmd.Wait()
		close(t.exited)
		return err
	}
	close(t.exited)
	t.life.Lock()
	defer t.life.Unlock()
	for t.killed != nil {
		end := t.killed
		select {
		case <-end:
		default:
			t.life.Unlock()
			<-end
			t.life.Lock()
			continue
		}
		break
	}
	err := t.cmd.Wait()
	t.reaped = true
	return err
}

// wait keeps how the shell ended. The screen goes once the subscribers have what it last
// showed: an ended terminal holds its exit status and nothing else.
func (t *term) wait() {
	err := t.reap()
	select {
	case <-t.readDone:
	case <-time.After(drainWait):
	}
	_ = t.pty.Close()
	select {
	case <-t.readDone:
	case <-time.After(drainWait):
	}
	t.scrMu.Lock()
	t.mu.Lock()
	t.running = false
	if ps := t.cmd.ProcessState; ps != nil {
		if ws, ok := ps.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			t.signal = unix.SignalName(ws.Signal())
		} else if err == nil || ps.Exited() {
			c := ps.ExitCode()
			t.exitCode = &c
		}
	}
	// Every subscriber that is owed a snapshot is made its last one, each tried once: one
	// may arrive while another's is made. The owner's first: the owner's is made whatever the
	// room, and guests are given it as their own room allows. One that has a snapshot on its
	// way is sent the last after it.
	// One that was sent the screen alone is owed the scrollback it skipped: the whole, last.
	for s := range t.subs {
		if s.screenOnly && !s.stale && !s.last && !s.gone {
			s.whole = true
			s.fallBehind()
		}
	}
	tried := map[*sub]bool{}
	var done func()
	for {
		var owed *sub
		for s := range t.subs {
			if s.stale && !s.last && !s.gone && s.then == nil && !tried[s] && (owed == nil || owed.guest && !s.guest) {
				owed = s
			}
		}
		if owed == nil {
			break
		}
		tried[owed] = true
		t.mu.Unlock()
		if done == nil {
			// Waited for like any other, and then kept for all of the last snapshots, which
			// are made one after another with nothing waited for between them.
			done = t.snapping(true)
		}
		t.cut(owed, true)
		t.mu.Lock()
	}
	if done != nil {
		done()
	}
	bye := jsonFrame(msgExit, exitMsg{ExitCode: t.exitCode, Signal: t.signal})
	finals := t.lastFrames()
	for s := range t.subs {
		if s.last {
			continue // the screen failed in a snapshot, and said so to every subscriber
		}
		t.sendLast(s, finals[s])
		if s.stale {
			// Still owed the screen: a guest that had no room for it, or one the screen had
			// none to give. It is never told of the exit in place of the screen: what it has
			// on its way goes, and the subscription then ends, and is attached again.
			s.drop()
			s.stale, s.last = false, true
			s.poke()
			continue
		}
		// Past the bounds if it must be: it is the last thing this subscriber is sent.
		t.srv.charge(int64(len(bye)))
		s.enqueue(bye)
		s.stale, s.last = false, true
	}
	scr := t.scr
	t.scr, t.tail = nil, nil
	t.mu.Unlock()
	t.scrMu.Unlock()
	if scr != nil {
		// Outside both: closing may wait for the screen while another terminal cuts its
		// scrollback.
		func() {
			defer func() { _ = recover() }()
			scr.Close()
		}()
	}
	close(t.done)
}

func (t *term) info() TermInfo {
	t.mu.Lock()
	defer t.mu.Unlock()
	return TermInfo{ID: t.id, Running: t.running && !t.lost, Lost: t.lost, ExitCode: t.exitCode, Signal: t.signal,
		Cols: t.cols, Rows: t.rows, Output: t.total, Unfinished: t.total - t.ground, Subscribers: len(t.subs)}
}

func (t *term) memory() (n uint64) {
	t.mu.Lock()
	scr := t.scr
	t.mu.Unlock()
	if scr == nil {
		return 0
	}
	defer func() { _ = recover() }()
	return scr.Memory()
}
