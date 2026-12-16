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
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/creack/pty"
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
	// Output waiting for all of one terminal's subscribers, and for every terminal's together.
	// Viewers have a part of each; the rest is the typists' alone.
	TerminalQueue int64
	MachineQueue  int64
	// Snapshots on their way to subscribers, every terminal's together. They are counted apart
	// from the output that waits: a snapshot is never thrown away for what comes after it.
	Snapshots int64
	// The longest the shell's output is left unread, a read at a time, while the typist is
	// behind, or with no typist every viewer that keeps up.
	Pause time.Duration
	// The shortest time from the end of one snapshot to a subscriber to the next one to it.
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
	if l.Pause <= 0 {
		l.Pause = 50 * time.Millisecond
	}
	if l.ResyncGap <= 0 {
		l.ResyncGap = time.Second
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
	// The reads that may follow one read, of what the terminal has ready, before the screen is
	// given what they took; and the size from which a read is taken to be one of output that
	// comes in bulk, half of the page a terminal hands over at once, and none follows it.
	readsMax = 256
	readBulk = 2 << 10
	// Output that comes this long after the last is the first of something new, not more of it.
	readRest = time.Millisecond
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
	staleRetry   = 50 * time.Millisecond
	// The most output a subscriber's writer sends in one write when more than one frame waits,
	// and the most frames: what the writer keeps for the next write grows with their number.
	writeBatch  = 64 << 10
	writeFrames = 1024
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
	srv *Server
	id  string
	pid int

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
	// The size of the last snapshot: what the next one is taken to need before it is made.
	snapSize int64
	// When a snapshot was last made for a viewer.
	viewSnap time.Time
	// The size last asked for and not yet looked at, and whether a goroutine is at it.
	sizeAsk *sizeAsk
	sizing  bool
	// The copies passed on since copyAt.
	copies   int
	copyAt   time.Time
	running  bool
	lost     bool
	exitCode *int
	signal   string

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
	t    *term
	conn net.Conn
	view bool

	// All under t.mu.
	// A snapshot on its way: sent before anything in q, and never dropped for it.
	snap      [][]byte
	snapBytes int64
	q         [][]byte
	queued    int64
	// What is being written: a frame of the snapshot, or frames of q.
	writing     int64
	writingSnap bool
	// It is owed a snapshot: it is new, or it fell behind and what waited for it was dropped.
	stale      bool
	staleSince time.Time
	// It has the screen as it stood before a string the program has not ended, and is sent
	// nothing more until that string has ended.
	held bool
	// It has had a snapshot of the screen as it is, the last of them sent by lastSnap.
	synced   bool
	lastSnap time.Time
	// Nothing follows what is queued.
	last bool
	gone bool
	// Input of this typist's that the terminal has taken and the typist has not been told of.
	taken int
	// Under t.inMu: input of this typist's that waits for the program.
	inWaiting int

	wake chan struct{}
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
	s.count(-s.queued)
	s.t.srv.charge(-s.queued)
	s.q, s.queued = nil, 0
}

// A subscriber that cannot be given what comes next loses what waits for it and is owed a
// snapshot: its memory is freed now, and nothing the shell wrote is lost, because the screen
// has it.
func (s *sub) fallBehind() {
	s.drop()
	s.stale, s.staleSince, s.held = true, time.Now(), false
	s.poke()
}

// dropViewer makes the viewer with the most waiting fall behind; false when none has any.
func (t *term) dropViewer() bool {
	var most *sub
	for s := range t.subs {
		if s.view && !s.gone && s.queued > 0 && (most == nil || s.queued > most.queued) {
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

func (t *term) offer(s *sub, f []byte) {
	if s.stale || s.gone || s.last {
		return
	}
	if !t.room(s, int64(len(f))) {
		s.fallBehind()
		return
	}
	s.enqueue(f)
}

// The most of the shell's output the reader gives the screen, and offers the subscribers, at
// once. The reader is let on while half a queue waits for the typist (see pace), so one more
// of these must fit in the other half, whatever the queue's size.
func (l Limits) batch() int {
	return int(min(readChunk, max(l.SubQueue/4, 1)))
}

// The reader's loop: the shell's output goes to the screen first and to the subscribers after,
// so a snapshot always holds everything a subscriber was not sent.
//
// A read returns what the kernel has at that moment, which for a program that prints short
// lines is often one line, and each thing given to the screen costs a call into it, a frame to
// every subscriber and a wake of every subscriber's writer whatever its size. So after a short
// read, what the terminal has ready by then is taken with it, up to a batch, and the screen is
// given it all at once. Nothing is waited for, and output that comes after a rest is not even
// asked about: the asking can wait for the kernel to finish handing over, which a lone key's
// echo would pay for and gain nothing by.
func (t *term) read() {
	defer close(t.readDone)
	buf := make([]byte, t.srv.lim.batch())
	rc, _ := t.pty.SyscallConn()
	var fed time.Time
	for {
		t.pace()
		n, err := t.pty.Read(buf)
		if err == nil && rc != nil && n < readBulk && time.Since(fed) < readRest {
			n += ready(rc, buf[n:])
		}
		if n > 0 {
			t.feed(buf[:n])
			fed = time.Now()
		}
		if err != nil {
			return
		}
	}
}

// ready reads into p what the terminal has to give at this moment and returns at once when it
// has no more: the terminal is asked whether it has anything before each read, so the read
// never waits, whether or not the file is one the runtime waits on. An end or a failure of
// the terminal is left for the reader's next read to find.
//
// It stops at the first read of readBulk bytes or more. The kernel hands a terminal's output
// over a page at a time and fills the next page while the last is being looked at: a reader
// that asks for page after page waits for each to be filled, where one that takes a page to
// the screen finds the next one there when it is back. Short reads are what cost a frame
// each, and they are what is put together here.
//
// It reads no more than readsMax times. A program that writes a byte at a time, as fast as
// they are read, would otherwise keep what was read first waiting until p was full.
func ready(rc syscall.RawConn, p []byte) (n int) {
	_ = rc.Read(func(fd uintptr) bool {
		ask := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
		for reads := 0; n < len(p) && reads < readsMax; reads++ {
			if k, err := unix.Poll(ask, 0); err != nil || k != 1 || ask[0].Revents&unix.POLLIN == 0 {
				break
			}
			m, err := unix.Read(int(fd), p[n:])
			if err != nil || m <= 0 {
				break
			}
			n += m
			if m >= readBulk {
				break
			}
		}
		// Done, whatever was read: returning false would wait for the terminal.
		return true
	})
	return n
}

// behind is what is on its way to s and not yet written, or -1 when nothing is: it fell behind
// and waits for a snapshot.
func (s *sub) behind() int64 {
	if s.gone || (s.stale && len(s.snap) == 0 && s.writing == 0) {
		return -1
	}
	return s.snapBytes + s.queued + s.writing
}

// Reading slower is how a flood is held: the kernel's terminal buffer fills and the program
// waits in its write. The reader follows the typist: while a snapshot or more than half a
// queue is on its way to every typist, each read is put off, for Pause at the most, so a
// typist that stalls slows the program and cannot stop it. Viewers are followed only when
// there is no typist: one that reads fast must not let the program outrun the typist, nor one
// that reads slowly hold the typist back.
func (t *term) pace() {
	lim := t.srv.lim
	deadline := time.Now().Add(lim.Pause)
	waited := false
	for {
		t.mu.Lock()
		typist := false
		for s := range t.subs {
			if !s.view && !s.gone {
				typist = true
				break
			}
		}
		least := int64(-1)
		for s := range t.subs {
			if s.view == typist {
				continue
			}
			if w := s.behind(); w >= 0 && (least < 0 || w < least) {
				least = w
			}
		}
		t.mu.Unlock()
		if least <= lim.SubQueue/2 || !time.Now().Before(deadline) {
			return
		}
		if !waited {
			waited = true
			t.srv.pauses.Add(1)
		}
		time.Sleep(2 * time.Millisecond)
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
		s.fallBehind()
		t.srv.chargeSnap(-s.snapBytes, s.view)
		s.snap, s.snapBytes = nil, 0
		// Not the time of its last snapshot set back: a piece of that one may still be on its
		// way out, and its end would be taken for the end of a snapshot of this screen.
		s.synced = false
	}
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
	// Typists first: what they need, viewers make room for.
	for _, view := range []bool{false, true} {
		for s := range t.subs {
			if s.view != view {
				continue
			}
			if s.stale {
				s.poke() // a snapshot may be possible now
				continue
			}
			for _, f := range fs {
				t.offer(s, f)
			}
			if view {
				continue
			}
			// A program's copy is for whoever may type, after the output it came in. A viewer
			// is never told of one, and a typist that is owed a snapshot is not either: a
			// copy is no part of the screen, and is not kept for later.
			for _, f := range copies {
				t.offer(s, f)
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
		t.copyAt, t.copies = now, 0
	}
	var fs [][]byte
	for _, text := range texts {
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
// snapshot, for whose making the reader waits, each time: no more often than ResyncGap.
func (t *term) due(s *sub, now time.Time, lost bool) bool {
	lim := t.srv.lim
	if lost && (s.held || now.Sub(s.staleSince) < lim.GroundWait) {
		return false
	}
	return !s.synced || now.Sub(s.lastSnap) >= lim.ResyncGap
}

// mayCut says, under mu, whether a snapshot would be made for s now. Making one keeps the
// reader waiting, so viewers, who may come and go as they like, are made one no more often
// than ViewerSnapshotGap between them all: the viewers owed one when it is made are given the
// same. A typist's is made when the typist is due it.
func (t *term) mayCut(s *sub, now time.Time) bool {
	if t.scr == nil || !t.due(s, now, t.ground < t.tailStart) {
		return false
	}
	return !s.view || now.Sub(t.viewSnap) >= t.srv.lim.ViewerSnapshotGap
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
func (t *term) cut(s *sub, force bool) bool {
	t.mu.Lock()
	if t.scr == nil || s.gone || s.last || !s.stale || (!force && (len(s.snap) > 0 || !t.mayCut(s, time.Now()))) {
		t.mu.Unlock()
		return false
	}
	head := func(n int, alone bool) []byte {
		return jsonFrame(msgSnap, snapMsg{Cols: t.cols, Rows: t.rows, Offset: t.ground, Bytes: n, Title: t.title, Status: t.status, Held: alone})
	}
	guess := int64(len(head(0, false))) + 16 + t.snapSize + int64(t.total-max(t.ground, t.tailStart))
	if force {
		t.srv.chargeSnap(guess, s.view)
	} else if !t.srv.reserveSnap(guess, s.view) {
		t.mu.Unlock()
		return false
	}
	t.mu.Unlock()

	var snap []byte
	var fault error
	made := t.call(func(scr Screen) {
		if q, ok := scr.(turns); ok {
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
	ok, before := made, t.fault
	if made {
		ok, after = t.faulted(fault)
	}
	if !ok || t.fault != before || snap == nil || s.gone {
		// The screen failed in making it, or had none to give: nothing is sent, and every
		// subscriber it failed for, this one too, is owed the next.
		t.srv.chargeSnap(-guess, s.view)
		return false
	}
	now := time.Now()
	var rest []byte
	lost := t.ground < t.tailStart
	if !lost {
		rest = t.tail[t.ground-t.tailStart:]
	}
	// At the shell's exit the tail may be lost for good: the last snapshot goes alone.
	alone := lost && !force
	if s.view && !force {
		t.viewSnap = now
		t.srv.viewSnaps.Add(1)
	}
	frames := [][]byte{head(len(snap), alone)}
	size := int64(len(frames[0]))
	for len(snap) > 0 {
		n := pieceOf(snap)
		frames = append(frames, frame(msgSnapData, snap[:n]))
		size += int64(n) + 5
		snap = snap[n:]
	}
	for _, f := range outFrames(rest) {
		frames = append(frames, f)
		size += int64(len(f))
	}
	t.snapSize = size - int64(len(frames[0])) - int64(len(rest))
	if more := size - guess; more > 0 && !force && !t.srv.reserveSnap(more, s.view) {
		// Larger than the last one, and past the bound: the next try knows its size.
		t.srv.chargeSnap(-guess, s.view)
		return false
	} else if more <= 0 || force {
		t.srv.chargeSnap(more, s.view)
	}
	give := func(to *sub) {
		to.snap = append(to.snap, frames...)
		to.snapBytes += size
		if to.synced {
			t.srv.resyncs.Add(1)
		}
		to.synced, to.lastSnap = true, now
		if alone {
			to.held = true
		} else {
			to.stale, to.held = false, false
		}
		to.poke()
	}
	give(s)
	if s.view && !force {
		for o := range t.subs {
			if o != s && o.view && o.stale && !o.gone && !o.last && len(o.snap) == 0 && t.due(o, now, lost) && t.srv.reserveSnap(size, true) {
				give(o)
			}
		}
	}
	return true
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

func (s *sub) run() {
	defer s.close()
	t := s.t
	var batch net.Buffers
	for {
		t.mu.Lock()
		if s.gone {
			t.mu.Unlock()
			return
		}
		if len(s.snap) == 0 && len(s.q) == 0 && s.stale && !s.last && t.mayCut(s, time.Now()) {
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
		var f []byte
		snap := false
		switch {
		case s.taken > 0:
			// Ahead of everything, and kept apart from the output that may be dropped: a typist
			// that was never told would wait with its next input for ever.
			f = jsonFrame(msgTaken, takenMsg{Bytes: s.taken})
			s.taken = 0
		case len(s.snap) > 0:
			snap = true
			f, s.snap[0] = s.snap[0], nil
			s.snap = s.snap[1:]
			s.snapBytes -= int64(len(f))
			s.writing, s.writingSnap = int64(len(f)), true
		case len(s.q) > 0:
			// Everything that waits, up to a batch, goes in one write, each frame as it is and
			// in its order: a subscriber that was slower than the program for a moment costs a
			// write for the moment, not one for each thing the program printed in it.
			var n int64
			for len(s.q) > 0 && (n == 0 || (n+int64(len(s.q[0])) <= writeBatch && len(batch) < writeFrames)) {
				n += int64(len(s.q[0]))
				batch = append(batch, s.q[0])
				s.q[0] = nil
				s.q = s.q[1:]
			}
			s.queued -= n
			s.writing, s.writingSnap = n, false
		default:
			last, stale := s.last, s.stale
			t.mu.Unlock()
			if last {
				return
			}
			// Memory another terminal frees, and time passing, wake nobody here.
			var retry <-chan time.Time
			if stale {
				retry = time.After(staleRetry)
			}
			select {
			case <-s.wake:
			case <-retry:
			}
			continue
		}
		t.mu.Unlock()
		_ = s.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
		var err error
		if len(batch) > 0 {
			// The write takes the frames out of a copy of the slice: batch keeps its room.
			out := batch
			_, err = out.WriteTo(s.conn)
			batch = batch[:0]
		} else {
			_, err = s.conn.Write(f)
		}
		t.mu.Lock()
		s.release()
		if snap && len(s.snap) == 0 {
			s.lastSnap = time.Now()
		}
		t.mu.Unlock()
		if err != nil {
			return
		}
	}
}

// release gives back the bytes of what was being written.
func (s *sub) release() {
	if s.writing == 0 {
		return
	}
	if s.writingSnap {
		s.t.srv.chargeSnap(-s.writing, s.view)
	} else {
		s.count(-s.writing)
		s.t.srv.charge(-s.writing)
	}
	s.writing = 0
}

func (s *sub) close() {
	t := s.t
	t.mu.Lock()
	if !s.gone {
		s.gone = true
		s.drop()
		t.srv.chargeSnap(-s.snapBytes, s.view)
		s.snap, s.snapBytes = nil, 0
		delete(t.subs, s)
	}
	t.mu.Unlock()
	_ = s.conn.Close()
	s.poke()
}

func (t *term) subscribe(conn net.Conn, view bool) (*sub, *Error) {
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
	s := &sub{t: t, conn: conn, view: view, stale: true, staleSince: time.Now(), wake: make(chan struct{}, 1)}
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
	defer t.mu.Unlock()
	if t.scr == nil || !t.running {
		return
	}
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
			t.offer(s, f)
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
		if err = t.srv.setsize(t.pty, &pty.Winsize{Rows: a.rows, Cols: a.cols}); err != nil {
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
		kept()
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.cols, t.rows = a.cols, a.rows
	f := jsonFrame(msgSize, sizeMsg{Cols: a.cols, Rows: a.rows})
	for s := range t.subs {
		t.offer(s, f)
	}
}

var signals = map[string]syscall.Signal{
	"HUP": syscall.SIGHUP, "INT": syscall.SIGINT, "QUIT": syscall.SIGQUIT,
	"TERM": syscall.SIGTERM, "KILL": syscall.SIGKILL,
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
	// may arrive while another's is made.
	tried := map[*sub]bool{}
	var done func()
	for {
		var owed *sub
		for s := range t.subs {
			if s.stale && !s.last && !s.gone && !tried[s] {
				owed = s
				break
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
	for s := range t.subs {
		if s.last {
			continue // the screen failed in a snapshot, and said so to every subscriber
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
