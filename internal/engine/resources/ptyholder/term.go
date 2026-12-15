// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"errors"
	"net"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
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
	// Over this much held by all screens together, no terminal is created.
	ScreenBytes uint64
	// The longest the shell's output is left unread, a read at a time, while the typist is
	// behind, or with no typist every viewer that keeps up.
	Pause time.Duration
	// The shortest time from the end of one snapshot to a subscriber to the next one to it.
	ResyncGap time.Duration
	// How long a new subscriber waits for a sequence the program has not finished, before it
	// is given the screen as it stood before that sequence.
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
	if l.ScreenBytes == 0 {
		l.ScreenBytes = 512 << 20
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
	// Output kept past the last point between sequences, so a snapshot cut there can be followed
	// by the start of the sequence in progress. A subscriber that arrives during a longer
	// sequence is given the screen as it stood before it, and the stream once it has ended.
	// A screen keeps a sequence that has not ended up to the same length, and takes nothing
	// of a longer one.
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
	// A screen's answers that may wait for a program that is not reading. Past it they are
	// dropped: a program that asks without end and reads nothing is owed no answer.
	replyMax = 1 << 20
	// How often a terminal being closed is looked at again.
	killTick = 50 * time.Millisecond
)

type term struct {
	srv *Server
	id  string
	pid int

	mu         sync.Mutex
	pty        *os.File
	cmd        *exec.Cmd
	cols, rows uint16
	// nil once the shell has exited and its last subscribers have their snapshot, or once the
	// screen has failed.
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
	// The frame being written, of the snapshot or of q.
	writing     int64
	writingSnap bool
	// It is owed a snapshot: it is new, or it fell behind and what waited for it was dropped.
	stale      bool
	staleSince time.Time
	// It has the screen as it stood before a sequence the program has not finished, and is
	// sent nothing more until that sequence has ended.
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

// The reader's loop: the shell's output goes to the screen first and to the subscribers after,
// so a snapshot always holds everything a subscriber was not sent.
func (t *term) read() {
	defer close(t.readDone)
	buf := make([]byte, readChunk)
	for {
		t.pace()
		n, err := t.pty.Read(buf)
		if n > 0 {
			t.feed(buf[:n])
		}
		if err != nil {
			return
		}
	}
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

// screen calls fn with the terminal's screen, under t.mu. A screen that panics ends its own
// terminal and no other: false, and the terminal is lost.
func (t *term) screen(fn func(Screen)) (ok bool) {
	scr := t.scr
	if scr == nil {
		return false
	}
	defer func() {
		if recover() != nil {
			ok = false
			t.fail()
		}
	}()
	fn(scr)
	return true
}

// fail ends a terminal whose screen can no longer be trusted. What the screen panicked with
// may hold what the terminal showed, so none of it is logged.
func (t *term) fail() {
	t.srv.logf("holder: %s: its screen failed; the terminal is lost", t.id)
	if scr := t.scr; scr != nil {
		// Whatever it still holds outside the holder's own memory is given back.
		func() {
			defer func() { _ = recover() }()
			scr.Close()
		}()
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
}

// faulted looks at what the screen says of itself after a call, under t.mu. A screen that
// cannot go on ends the terminal: false. One that was begun again empty no longer holds what
// the subscribers were sent, so each of them is owed a snapshot before anything more, at once
// and in place of whatever was on its way. What the fault says may hold what the terminal
// showed, so it is not logged.
func (t *term) faulted() (ok bool) {
	var err error
	if !t.screen(func(scr Screen) { err = scr.Fault() }) {
		return false
	}
	if err == nil || err == t.fault {
		return true
	}
	t.fault = err
	if errors.Is(err, ErrScreenEnded) {
		t.fail()
		return false
	}
	t.srv.logf("holder: %s: its screen failed and was begun again empty", t.id)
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
	return true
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

func (t *term) feed(p []byte) {
	t.mu.Lock()
	var e Effects
	var out []byte
	ok := t.screen(func(scr Screen) {
		var g uint64
		out, g = scr.Write(p)
		t.total += uint64(len(out))
		t.ground = min(max(g, t.ground), t.total)
		e = scr.Effects()
	})
	if !ok || !t.faulted() {
		t.mu.Unlock()
		return
	}
	// Only what the screen hands on goes further, never what the program wrote.
	p = out
	// A screen that was begun again stands at or past the place it began again at, which is
	// past where the tail starts: the tail is cut to it like any other.
	t.tail = append(t.tail, p...)
	if d := t.ground - t.tailStart; t.ground > t.tailStart {
		t.tail = append(t.tail[:0], t.tail[d:]...)
		t.tailStart = t.ground
	}
	if len(t.tail) > tailMax {
		t.tail, t.tailStart = t.tail[:0], t.total
	}
	if e.Title != nil {
		t.title = clip(*e.Title)
	}
	if e.Status != nil {
		t.status = clip(*e.Status)
	}
	// e.Clipboard goes nowhere yet: no subscriber is told of a program's copy.
	fs := outFrames(p)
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
		}
	}
	t.mu.Unlock()
	if len(e.Reply) > 0 {
		// Not waited for: a program that floods and reads nothing must not stop its own reader.
		t.typed(append([]byte(nil), e.Reply...), nil)
	}
}

func clip(s string) string {
	if len(s) > labelMax {
		return s[:labelMax]
	}
	return s
}

// due says whether s, owed a snapshot, may be given one now. With the tail lost, the program
// is in a sequence too long to keep: s waits GroundWait for its end and is then given the
// screen as it stood before the sequence, once. A subscriber that keeps falling behind costs
// a snapshot, made under the terminal's lock, each time: no more often than ResyncGap.
func (t *term) due(s *sub, now time.Time, lost bool) bool {
	lim := t.srv.lim
	if lost && (s.held || now.Sub(s.staleSince) < lim.GroundWait) {
		return false
	}
	return !s.synced || now.Sub(s.lastSnap) >= lim.ResyncGap
}

// cut gives s a snapshot and, from the snapshot's offset, everything after it, under the one
// lock that also orders the reader: no byte falls between the two and none comes twice.
//
// A subscriber is never sent bytes from the middle of a sequence. When the program is in one
// too long to be kept, s is given the snapshot alone and told so: the screen as it stood
// before the sequence. It stays owed a snapshot, and gets it, with the stream, once the
// sequence has ended; if it never ends, what s has says that the screen is held.
//
// Making a snapshot holds the lock the reader needs, so viewers, who may come and go as they
// like, are made one no more often than ViewerSnapshotGap between them all: the viewers owed
// one when it is made are given the same. A typist's is made when the typist is due it.
func (t *term) cut(s *sub, force bool) bool {
	if t.scr == nil {
		return false
	}
	lim := t.srv.lim
	now := time.Now()
	var rest []byte
	lost := t.ground < t.tailStart
	if !lost {
		rest = t.tail[t.ground-t.tailStart:]
	}
	if !force {
		if !t.due(s, now, lost) {
			return false
		}
		if s.view && now.Sub(t.viewSnap) < lim.ViewerSnapshotGap {
			return false
		}
	}
	// At the shell's exit the tail may be lost for good: the last snapshot goes alone.
	alone := lost && !force
	head := func(n int) []byte {
		return jsonFrame(msgSnap, snapMsg{Cols: t.cols, Rows: t.rows, Offset: t.ground, Bytes: n, Title: t.title, Status: t.status, Held: alone})
	}
	guess := int64(len(head(0))) + 16 + t.snapSize + int64(len(rest))
	if force {
		t.srv.chargeSnap(guess, s.view)
	} else if !t.srv.reserveSnap(guess, s.view) {
		return false
	}
	var snap []byte
	if !t.screen(func(scr Screen) { snap = scr.Snapshot() }) {
		t.srv.chargeSnap(-guess, s.view)
		return false
	}
	if before := t.fault; !t.faulted() || t.fault != before {
		// The screen failed in making it: what it made is not sent, and every subscriber,
		// this one too, is owed the next.
		t.srv.chargeSnap(-guess, s.view)
		return false
	}
	if s.view && !force {
		t.viewSnap = time.Now()
		t.srv.viewSnaps.Add(1)
	}
	frames := [][]byte{head(len(snap))}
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
	for {
		t.mu.Lock()
		if s.gone {
			t.mu.Unlock()
			return
		}
		if len(s.snap) == 0 && len(s.q) == 0 && s.stale && !s.last {
			t.cut(s, false)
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
			f, s.q[0] = s.q[0], nil
			s.q = s.q[1:]
			s.queued -= int64(len(f))
			s.writing, s.writingSnap = int64(len(f)), false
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
		_, err := s.conn.Write(f)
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

// release gives back the bytes of the frame that was being written.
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

// resize changes the size of the screen and of the program's terminal together. A size the
// screen refuses, or the terminal, leaves both as they were, and the typist that asked is
// told the size that was kept. When the terminal refuses the size and the screen will not
// take the old one back, the screen's is the terminal's size from then on, for everyone: it
// is the size every snapshot has.
func (t *term) resize(cols, rows uint16, from *sub) {
	cols, rows = clampSize(cols), clampSize(rows)
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.scr == nil || !t.running || (cols == t.cols && rows == t.rows) {
		return
	}
	var err error
	if !t.screen(func(scr Screen) { err = scr.Resize(cols, rows) }) || !t.faulted() {
		return
	}
	if err == nil {
		if err = t.srv.setsize(t.pty, &pty.Winsize{Rows: rows, Cols: cols}); err != nil {
			var back error
			if !t.screen(func(scr Screen) { back = scr.Resize(t.cols, t.rows) }) || !t.faulted() {
				return
			}
			if back != nil {
				t.srv.logf("holder: %s: the terminal refused a size its screen then kept", t.id)
				err = nil
			}
		}
	}
	if err != nil {
		t.offer(from, jsonFrame(msgSize, sizeMsg{Cols: t.cols, Rows: t.rows}))
		return
	}
	t.cols, t.rows = cols, rows
	f := jsonFrame(msgSize, sizeMsg{Cols: cols, Rows: rows})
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
	bye := jsonFrame(msgExit, exitMsg{ExitCode: t.exitCode, Signal: t.signal})
	for s := range t.subs {
		if s.last {
			continue
		}
		if s.stale {
			t.cut(s, true)
		}
		if s.last {
			continue // the screen failed in that snapshot, and said so to every subscriber
		}
		// Past the bounds if it must be: it is the last thing this subscriber is sent.
		t.srv.charge(int64(len(bye)))
		s.enqueue(bye)
		s.stale, s.last = false, true
	}
	t.screen(func(scr Screen) { scr.Close() })
	t.scr, t.tail = nil, nil
	t.mu.Unlock()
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
	defer t.mu.Unlock()
	t.screen(func(scr Screen) { n = scr.Memory() })
	return n
}
