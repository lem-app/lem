// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"net"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
)

// Limits bound what the holder keeps. The screens bound their own memory; these bound the
// number of things and the bytes waiting for subscribers.
type Limits struct {
	Terminals   int
	Subscribers int // of one terminal
	Connections int
	// Output one subscriber may have waiting before it is given a snapshot in its place.
	SubQueue int64
	// Bytes waiting for all of one terminal's subscribers, and for every terminal's together.
	TerminalQueue int64
	MachineQueue  int64
	// Over this much held by all screens together, no terminal is created.
	ScreenBytes uint64
	// The longest the shell's output is left unread, a read at a time, while every subscriber
	// that keeps up is behind.
	Pause time.Duration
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
	if l.ScreenBytes == 0 {
		l.ScreenBytes = 512 << 20
	}
	if l.Pause <= 0 {
		l.Pause = 50 * time.Millisecond
	}
	return l
}

const (
	readChunk = 32 << 10
	// Output kept past the last point between sequences, so a snapshot cut there can be followed
	// by the start of the sequence in progress. A longer sequence makes a new subscriber wait
	// for its end.
	tailMax = 64 << 10
	// A title or status record longer than this is cut: both ride in every snapshot's header.
	labelMax = 4 << 10
	// How long a shell that has exited may leave output unread in its terminal.
	drainWait = 500 * time.Millisecond
	// From the hangup to the kill of a terminal being closed.
	killGrace = 2 * time.Second
	// A subscriber that takes nothing for this long is dropped; the engine attaches again.
	writeTimeout = 30 * time.Second
	staleRetry   = 100 * time.Millisecond
	// Frames of input that may wait for a shell that is not reading; a typist's connection is
	// not read further until there is room.
	inputQueue = 16
)

type term struct {
	srv *Server
	id  string
	pid int

	mu         sync.Mutex
	pty        *os.File
	cmd        *exec.Cmd
	cols, rows uint16
	// nil once the shell has exited and its last subscribers have their snapshot.
	scr Screen
	// Bytes the screen has taken, the last offset between sequences, and the bytes from
	// tailStart to total.
	total, ground, tailStart uint64
	tail                     []byte
	title, status            string
	subs                     map[*sub]struct{}
	queued, peak             int64
	running                  bool
	exitCode                 *int
	signal                   string

	in       chan []byte
	readDone chan struct{}
	done     chan struct{}
}

type sub struct {
	t    *term
	conn net.Conn
	view bool

	// All under t.mu.
	q       [][]byte
	queued  int64
	writing int64
	// It is owed a snapshot: it is new, or it fell behind and what waited for it was dropped.
	stale bool
	// It has had a snapshot before.
	synced bool
	// Nothing follows what is queued.
	last bool
	gone bool

	wake chan struct{}
}

// account keeps the terminal's own count; the machine's is the server's.
func (t *term) account(n int64) {
	t.queued += n
	if t.queued > t.peak {
		t.peak = t.queued
		t.srv.notePeakOfTerm(t.peak)
	}
}

// enqueue adds a frame whose bytes the machine's count already holds.
func (s *sub) enqueue(f []byte) {
	s.q = append(s.q, f)
	s.queued += int64(len(f))
	s.t.account(int64(len(f)))
	s.poke()
}

func (s *sub) poke() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func (s *sub) drop() {
	s.t.account(-s.queued)
	s.t.srv.charge(-s.queued)
	s.q, s.queued = nil, 0
}

// A subscriber that cannot be given f within the bounds loses what waits for it and is owed a
// snapshot: its memory is freed now, and nothing the shell wrote is lost, because the screen
// has it.
func (t *term) offer(s *sub, f []byte) {
	if s.stale || s.gone || s.last {
		return
	}
	n := int64(len(f))
	lim := t.srv.lim
	if s.queued+n > lim.SubQueue || t.queued+n > lim.TerminalQueue || !t.srv.reserve(n) {
		s.drop()
		s.stale = true
		s.poke()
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

// Reading slower is how a flood is held: the kernel's terminal buffer fills and the program
// waits in its write. Only a subscriber that keeps up slows it, and only for Pause a read, so
// one that stalls cannot stop the program for the others: it falls behind and gets a snapshot.
func (t *term) pace() {
	lim := t.srv.lim
	deadline := time.Now().Add(lim.Pause)
	waited := false
	for {
		t.mu.Lock()
		least := int64(-1)
		for s := range t.subs {
			if s.stale || s.gone {
				continue
			}
			if w := s.queued + s.writing; least < 0 || w < least {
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

func (t *term) feed(p []byte) {
	t.mu.Lock()
	if t.scr == nil {
		t.mu.Unlock()
		return
	}
	g := t.scr.Write(p)
	t.total += uint64(len(p))
	t.ground = min(max(g, t.ground), t.total)
	t.tail = append(t.tail, p...)
	if d := t.ground - t.tailStart; t.ground > t.tailStart {
		t.tail = append(t.tail[:0], t.tail[d:]...)
		t.tailStart = t.ground
	}
	if len(t.tail) > tailMax {
		t.tail, t.tailStart = t.tail[:0], t.total
	}
	e := t.scr.Effects()
	if e.Title != nil {
		t.title = clip(*e.Title)
	}
	if e.Status != nil {
		t.status = clip(*e.Status)
	}
	// e.Clipboard goes nowhere yet: no subscriber is told of a program's copy.
	f := frame(msgOutput, p)
	for s := range t.subs {
		if s.stale {
			s.poke() // a snapshot may be possible now
			continue
		}
		t.offer(s, f)
	}
	t.mu.Unlock()
	if len(e.Reply) > 0 {
		// Not waited for: a program that floods and reads nothing must not stop its own reader.
		select {
		case t.in <- append([]byte(nil), e.Reply...):
		default:
		}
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
func (t *term) cut(s *sub, force bool) bool {
	if t.scr == nil {
		return false
	}
	var rest []byte
	if t.ground >= t.tailStart {
		rest = t.tail[t.ground-t.tailStart:]
	} else if !force {
		return false
	}
	snap := t.scr.Snapshot()
	frames := [][]byte{jsonFrame(msgSnap, snapMsg{Cols: t.cols, Rows: t.rows, Offset: t.ground, Bytes: len(snap), Title: t.title, Status: t.status})}
	for len(snap) > 0 {
		n := min(len(snap), MaxFrame)
		frames = append(frames, frame(msgSnapData, snap[:n]))
		snap = snap[n:]
	}
	if len(rest) > 0 {
		frames = append(frames, frame(msgOutput, rest))
	}
	var size int64
	for _, f := range frames {
		size += int64(len(f))
	}
	// One snapshot is let through when nothing else waits, whatever its size: a bound that a
	// snapshot alone exceeds would otherwise end the terminal for everyone.
	switch {
	case force:
		t.srv.charge(size)
	case t.queued > 0 && t.queued+size > t.srv.lim.TerminalQueue:
		return false
	case t.srv.reserve(size):
	case t.srv.used.Load() > 0:
		return false
	default:
		t.srv.charge(size)
	}
	for _, f := range frames {
		s.enqueue(f)
	}
	if s.synced {
		t.srv.resyncs.Add(1)
	}
	s.stale, s.synced = false, true
	return true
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
		if len(s.q) == 0 && s.stale {
			t.cut(s, false)
		}
		if len(s.q) == 0 {
			last, stale := s.last, s.stale
			t.mu.Unlock()
			if last {
				return
			}
			// Memory another terminal frees wakes nobody here.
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
		f := s.q[0]
		s.q[0] = nil
		s.q = s.q[1:]
		s.queued -= int64(len(f))
		s.writing = int64(len(f))
		t.mu.Unlock()
		_ = s.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
		_, err := s.conn.Write(f)
		t.mu.Lock()
		s.writing = 0
		t.account(-int64(len(f)))
		t.srv.charge(-int64(len(f)))
		t.mu.Unlock()
		if err != nil {
			return
		}
	}
}

func (s *sub) close() {
	t := s.t
	t.mu.Lock()
	if !s.gone {
		s.gone = true
		s.drop()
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
	if len(t.subs) >= t.srv.lim.Subscribers {
		return nil, errf(CodeExhausted, "the terminal has %d subscribers", len(t.subs))
	}
	s := &sub{t: t, conn: conn, view: view, stale: true, wake: make(chan struct{}, 1)}
	t.subs[s] = struct{}{}
	return s, nil
}

// typed hands p to the shell as input. It waits for room unless stop closes first.
func (t *term) typed(p []byte, stop <-chan struct{}) {
	select {
	case t.in <- p:
	case <-t.done:
	case <-stop:
	}
}

func (t *term) write() {
	for {
		select {
		case p := <-t.in:
			if _, err := t.pty.Write(p); err != nil {
				return
			}
		case <-t.done:
			return
		}
	}
}

func clampSize(v uint16) uint16 { return min(max(v, 2), 1000) }

func (t *term) resize(cols, rows uint16) {
	cols, rows = clampSize(cols), clampSize(rows)
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.scr == nil || !t.running || (cols == t.cols && rows == t.rows) {
		return
	}
	if err := pty.Setsize(t.pty, &pty.Winsize{Rows: rows, Cols: cols}); err != nil {
		return
	}
	t.scr.Resize(cols, rows)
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
	// Not Fd(): it would make the file blocking, and a close could no longer end a read.
	pgrp := 0
	if rc, err := t.pty.SyscallConn(); err == nil {
		_ = rc.Control(func(fd uintptr) { pgrp, _ = unix.IoctlGetInt(int(fd), unix.TIOCGPGRP) })
	}
	if pgrp <= 1 {
		pgrp = t.pid
	}
	_ = syscall.Kill(-pgrp, sig)
	return nil
}

// The shell is the leader of its session and of a group of the same number.
func (t *term) kill() {
	t.mu.Lock()
	running := t.running
	t.mu.Unlock()
	if !running {
		return
	}
	_ = syscall.Kill(-t.pid, syscall.SIGHUP)
	_ = syscall.Kill(-t.pid, syscall.SIGCONT)
	_ = t.pty.Close()
	go func() {
		select {
		case <-t.done:
		case <-time.After(killGrace):
			_ = syscall.Kill(-t.pid, syscall.SIGKILL)
		}
	}()
}

// wait reaps the shell and keeps how it ended. The screen goes once the subscribers have what
// it last showed: an ended terminal holds its exit status and nothing else.
func (t *term) wait() {
	err := t.cmd.Wait()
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
		if s.stale {
			t.cut(s, true)
		}
		// Past the bounds if it must be: it is the last thing this subscriber is sent.
		t.srv.charge(int64(len(bye)))
		s.enqueue(bye)
		s.last = true
	}
	t.scr.Close()
	t.scr, t.tail = nil, nil
	t.mu.Unlock()
	close(t.done)
}

func (t *term) info() TermInfo {
	t.mu.Lock()
	defer t.mu.Unlock()
	return TermInfo{ID: t.id, Running: t.running, ExitCode: t.exitCode, Signal: t.signal,
		Cols: t.cols, Rows: t.rows, Output: t.total, Subscribers: len(t.subs)}
}

func (t *term) memory() uint64 {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.scr == nil {
		return 0
	}
	return t.scr.Memory()
}
