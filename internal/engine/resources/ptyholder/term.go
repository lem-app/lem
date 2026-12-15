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
	tailMax = 64 << 10
	// A title or status record longer than this is cut: both ride in every snapshot's header.
	labelMax = 4 << 10
	// How long a shell that has exited may leave output unread in its terminal.
	drainWait = 500 * time.Millisecond
	// From the hangup to the kill of a terminal being closed.
	killGrace = 2 * time.Second
	// A subscriber that takes nothing for this long is dropped; the engine attaches again.
	writeTimeout = 30 * time.Second
	staleRetry   = 50 * time.Millisecond
	// Input that may wait for a program that is not reading. Past it the typist is refused:
	// its connection is always read, so that a signal or a resize never waits behind input.
	inputMax = 1 << 20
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
	running  bool
	// The shell has been waited for: its process ID no longer names it.
	reaped   bool
	closing  bool
	killed   chan struct{}
	lost     bool
	exitCode *int
	signal   string

	inMu    sync.Mutex
	inQ     [][]byte
	inBytes int
	inWake  chan struct{}

	readDone chan struct{}
	done     chan struct{}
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
	// It has had a snapshot before, the last of them sent by lastSnap.
	synced   bool
	lastSnap time.Time
	// Nothing follows what is queued.
	last bool
	gone bool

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
		s.lastSnap = time.Time{}
	}
	return true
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
	var f []byte
	if len(p) > 0 {
		f = frame(msgOutput, p)
	}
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
			if f != nil {
				t.offer(s, f)
			}
		}
	}
	t.mu.Unlock()
	if len(e.Reply) > 0 {
		// Not waited for: a program that floods and reads nothing must not stop its own reader.
		t.typed(append([]byte(nil), e.Reply...))
	}
}

func clip(s string) string {
	if len(s) > labelMax {
		return s[:labelMax]
	}
	return s
}

// cut gives s a snapshot and, from the snapshot's offset, everything after it, under the one
// lock that also orders the reader: no byte falls between the two and none comes twice.
//
// A subscriber is never sent bytes from the middle of a sequence. When the program is in one
// too long to be kept, s waits GroundWait for its end, and is then given the snapshot alone:
// the screen as it stood before the sequence. It stays owed a snapshot, and gets it, with the
// stream, once the sequence has ended.
func (t *term) cut(s *sub, force bool) bool {
	if t.scr == nil {
		return false
	}
	lim := t.srv.lim
	now := time.Now()
	var rest []byte
	alone := false
	if t.ground >= t.tailStart {
		rest = t.tail[t.ground-t.tailStart:]
	} else if !force {
		if s.held || now.Sub(s.staleSince) < lim.GroundWait {
			return false
		}
		alone = true
	}
	// A subscriber that keeps falling behind costs a snapshot, made under this lock, each
	// time: no more often than this.
	if !force && s.synced && now.Sub(s.lastSnap) < lim.ResyncGap {
		return false
	}
	head := jsonFrame(msgSnap, snapMsg{Cols: t.cols, Rows: t.rows, Offset: t.ground, Bytes: 0, Title: t.title, Status: t.status})
	guess := int64(len(head)) + 16 + t.snapSize + int64(len(rest))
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
	frames := [][]byte{jsonFrame(msgSnap, snapMsg{Cols: t.cols, Rows: t.rows, Offset: t.ground, Bytes: len(snap), Title: t.title, Status: t.status})}
	size := int64(len(frames[0]))
	for len(snap) > 0 {
		n := pieceOf(snap)
		frames = append(frames, frame(msgSnapData, snap[:n]))
		size += int64(n) + 5
		snap = snap[n:]
	}
	if len(rest) > 0 {
		frames = append(frames, frame(msgOutput, rest))
		size += int64(len(rest)) + 5
	}
	t.snapSize = size - int64(len(frames[0])) - int64(len(rest))
	if more := size - guess; more > 0 && !force && !t.srv.reserveSnap(more, s.view) {
		// Larger than the last one, and past the bound: the next try knows its size.
		t.srv.chargeSnap(-guess, s.view)
		return false
	} else if more <= 0 || force {
		t.srv.chargeSnap(more, s.view)
	}
	s.snap = append(s.snap, frames...)
	s.snapBytes += size
	if s.synced {
		t.srv.resyncs.Add(1)
	}
	s.synced, s.lastSnap = true, now
	if alone {
		s.held = true
	} else {
		s.stale, s.held = false, false
	}
	s.poke()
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
		snap := len(s.snap) > 0
		switch {
		case snap:
			f, s.snap[0] = s.snap[0], nil
			s.snap = s.snap[1:]
			s.snapBytes -= int64(len(f))
		case len(s.q) > 0:
			f, s.q[0] = s.q[0], nil
			s.q = s.q[1:]
			s.queued -= int64(len(f))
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
		s.writing, s.writingSnap = int64(len(f)), snap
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

// typed queues p as input for the shell and never waits: false when more input waits for a
// program that is not reading than the holder keeps.
func (t *term) typed(p []byte) bool {
	select {
	case <-t.done:
		return true
	default:
	}
	t.inMu.Lock()
	defer t.inMu.Unlock()
	if t.inBytes+len(p) > inputMax {
		return false
	}
	t.inQ = append(t.inQ, p)
	t.inBytes += len(p)
	select {
	case t.inWake <- struct{}{}:
	default:
	}
	return true
}

func (t *term) write() {
	for {
		t.inMu.Lock()
		var p []byte
		if len(t.inQ) > 0 {
			p, t.inQ[0] = t.inQ[0], nil
			t.inQ = t.inQ[1:]
		}
		t.inMu.Unlock()
		if p == nil {
			select {
			case <-t.inWake:
				continue
			case <-t.done:
				return
			}
		}
		_, err := t.pty.Write(p)
		t.inMu.Lock()
		t.inBytes -= len(p)
		t.inMu.Unlock()
		if err != nil {
			return
		}
	}
}

func clampSize(v uint16) uint16 { return min(max(v, 2), 1000) }

// resize changes the size of the screen and of the program's terminal together. A size the
// screen refuses, or the terminal, leaves both as they were, and the typist that asked is
// told the size that was kept.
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
		if err = pty.Setsize(t.pty, &pty.Winsize{Rows: rows, Cols: cols}); err != nil {
			if !t.screen(func(scr Screen) { _ = scr.Resize(t.cols, t.rows) }) || !t.faulted() {
				return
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
// does not say which that is.
func (t *term) signalTo(name string) *Error {
	sig, ok := signals[name]
	if !ok {
		return errf(CodeInvalid, "no such signal")
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.running {
		return nil
	}
	pgrp := t.foreground()
	if pgrp == 0 {
		pgrp = t.pid
	}
	_ = syscall.Kill(-pgrp, sig)
	return nil
}

// members is every process of the shell's session that the holder can be sure of. The shell
// leads the session, so the session has the shell's process ID for as long as one process is
// in it; once the shell has been waited for, the number is the session's only while a process
// seen in it before is still there, and what was seen is kept in known.
func (t *term) members(known map[proc]bool) []proc {
	t.mu.Lock()
	reaped := t.reaped
	t.mu.Unlock()
	now, ok := sessionProcs(t.pid)
	if !ok {
		return nil
	}
	if reaped {
		same := false
		for _, p := range now {
			if known[p] {
				same = true
				break
			}
		}
		if !same {
			return nil
		}
	}
	for _, p := range now {
		known[p] = true
	}
	return now
}

// kill ends everything that belongs to the terminal: every process of the shell's session is
// hung up and, if it stays, killed. An interactive shell puts each job in a process group of
// its own, so the shell's group alone would leave a job that ignores the hangup. The returned
// channel closes when that is done.
//
// Not reached: a process that left the session (a daemon that called setsid), one the user
// may not signal (it runs as another user), and whatever a shell that exited by itself left
// running, because the session's number may by then be another session's.
func (t *term) kill() <-chan struct{} {
	t.mu.Lock()
	if t.closing || t.reaped {
		end := t.killed
		t.mu.Unlock()
		if end == nil {
			end = make(chan struct{})
			close(end)
		}
		return end
	}
	end := make(chan struct{})
	t.closing, t.killed = true, end
	// Under the lock the shell is not yet waited for: its number names it and its session.
	fg := t.foreground()
	t.mu.Unlock()
	known := map[proc]bool{}
	hup := func(pid int) {
		_ = syscall.Kill(pid, syscall.SIGHUP)
		_ = syscall.Kill(pid, syscall.SIGCONT)
	}
	for _, p := range t.members(known) {
		hup(p.pid)
	}
	// Where the session cannot be listed, the two groups the kernel names are all there is.
	t.mu.Lock()
	if !t.reaped {
		hup(-t.pid)
		if fg != 0 {
			hup(-fg)
		}
	}
	t.mu.Unlock()
	_ = t.pty.Close()
	go func() {
		defer close(end)
		grace := time.Now().Add(killGrace)
		for stop := grace.Add(killGrace); time.Now().Before(stop); time.Sleep(50 * time.Millisecond) {
			left := t.members(known)
			t.mu.Lock()
			reaped := t.reaped
			if len(left) == 0 && !reaped && time.Now().After(grace) {
				_ = syscall.Kill(-t.pid, syscall.SIGKILL)
			}
			t.mu.Unlock()
			if len(left) == 0 && reaped {
				return
			}
			if time.Now().After(grace) {
				for _, p := range left {
					_ = syscall.Kill(p.pid, syscall.SIGKILL)
				}
			}
		}
	}()
	return end
}

// wait reaps the shell and keeps how it ended. The screen goes once the subscribers have what
// it last showed: an ended terminal holds its exit status and nothing else.
func (t *term) wait() {
	err := t.cmd.Wait()
	t.mu.Lock()
	t.reaped = true
	t.mu.Unlock()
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
		Cols: t.cols, Rows: t.rows, Output: t.total, Subscribers: len(t.subs)}
}

func (t *term) memory() (n uint64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.screen(func(scr Screen) { n = scr.Memory() })
	return n
}
