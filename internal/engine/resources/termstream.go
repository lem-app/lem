// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"slices"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/engine/resources/internal/osc52"
	"github.com/lem-app/lem/internal/engine/resources/internal/vtparse"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/screen"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// subscriber is what the manager asks of the terminal service beyond a provider's operations:
// a terminal is reached by a subscription, and which kind is the whole of what the attachment
// may do. guest says that the subscription is for a guest's attachment: the holder keeps
// what guests hold apart from the owner's, so that the owner never waits for a guest.
// CarriesFiles says whether this attachment's page may put files on the machine.
func (s *TermStream) CarriesFiles() bool { return s.files }

// FilesNeedRestart says whether this attachment's page would take files once the terminal
// service is restarted.
func (s *TermStream) FilesNeedRestart() bool { return s.filesRestart }

type subscriber interface {
	View(ctx context.Context, id string, guest bool) (*ptyholder.View, error)
	Type(ctx context.Context, id string, guest bool) (*ptyholder.Typist, error)
}

const (
	tagStdout byte = 1
	// A DAT of output carries one tag byte and at most this much of what the program wrote.
	maxOutput = wire.MaxSnapshotChunk - 1
	// The first snapshot of an attachment: a program in the middle of a long string keeps a
	// new subscriber waiting a quarter of a second, and a screen at its bound takes a while to
	// describe itself.
	firstSnapshot = 10 * time.Second
	// DATs made and not yet taken by the connection. Two: past them the holder's connection
	// is left unread, which is how the holder learns this browser's pace, and what waits here
	// is lag the holder cannot see and a browser that falls behind still has to draw.
	streamQueue = 2
	// Notices made and not yet taken by the connection.
	noticeQueue = 2
	// A frame shows one notice for five seconds and the next no sooner than five after, and
	// of those that wait it keeps the last. So a frame is sent one notice in ten seconds,
	// holding everything it is to be told by then: none it was sent is ever displaced.
	noticeEvery  = 10 * time.Second
	noticeSettle = 50 * time.Millisecond
	// A frame's resizes, one after another, reach the terminal this far apart at the least.
	resizeEvery = 100 * time.Millisecond
	// A frame typed in this recently is in use: one that only resizes does not take the
	// terminal's size from it.
	sizeInUse = 10 * time.Second
	// A browser that takes none of a snapshot for this long has its attachment ended: the
	// holder keeps the snapshot for it until it has it.
	snapshotStall = 30 * time.Second
	// And a guest's that takes it has the whole of it within snapshotStall and what it takes
	// at this many bytes a second, so that taking a little now and then holds none for hours.
	// A snapshot can be larger than the screen it comes from: one of 16 MiB whose cells
	// alternate two 24-bit colours gives some 33 MiB, and 58 MiB where background and
	// foreground both alternate.
	snapshotRate = 32 << 10
	// A copy goes in only where the frame's parser is between sequences, and not this long
	// after the program made it.
	copyHold = time.Second
	// How long the holder is given to say which size holds after one was asked for.
	sizeWait = 2 * time.Second
	// What a typist's last input may still be on its way to the terminal for, before its
	// subscription is replaced.
	inputDrain = 500 * time.Millisecond
)

const (
	// A frame's size that is not the terminal's for this long is told so. Shorter spells
	// are the ordinary ones: a resize on its way.
	sizeSettle = 400 * time.Millisecond
	// The least time between two sizes forced on one terminal by attachments that found it
	// at another's size: two windows of different sizes typed in by turns change the
	// terminal's size, and are each drawn again, no more often.
	reassertGap = 2 * time.Second
)

// TermStream is one attachment to a terminal: a subscription at the holder, as the DATs of a
// snapshot stream. A view attachment holds a subscription that cannot type, size or signal,
// so nothing sent on it can reach the terminal whatever passes the layers above.
type TermStream struct {
	// The page's colours (termcolours.go): the latest said, the last passed on, and the wait
	// before the next may be.
	colours, coloursSent *screen.PageColours
	coloursWait          *time.Timer

	m    *Manager
	id   string
	view bool
	// Not the owner's.
	guest bool
	// The owner's, typing, and it asked for the program's copies.
	copies bool
	// The owner's, typing, on a holder that can say where the terminal is: its page may put
	// files on the machine through it (files.go).
	files bool
	// The owner's, typing, without files only because the holder is too old to say where.
	filesRestart bool
	// A typist whose frame draws the terminal at the terminal's size, as a view does, and so
	// is told that size (tag 7) before what is drawn at it, its first snapshot included. It
	// shows plainly that its window is not the terminal's size, so it is told so (NoticeSizeOff)
	// only of a size of its own that the holder refused.
	follow bool

	out   chan []byte
	notes chan []byte
	done  chan struct{}
	once  sync.Once
	// NextDAT's own: a snapshot's begin has gone to the connection and its end has not.
	inSnap bool

	// The reader's own: where the frame's parser stands in the output, and a copy that
	// waits for it to stand between sequences.
	vt       vtparse.Tracker
	copyHeld []byte
	copyAt   time.Time

	// One input or resize at a time, so that a subscription is replaced between two of them.
	imu sync.Mutex

	mu  sync.Mutex
	sub *ptyholder.View
	// nil on a view attachment.
	typ *ptyholder.Typist
	// The subscription the reader moves to when the one it reads ends.
	next *ptyholder.Typist
	// The terminal's size as the holder last said it, and the size this frame has.
	cols, rows uint16
	asked      [2]uint16
	// The size a view's or a following typist's frame was last told.
	told     [2]uint16
	sizeCh   chan struct{}
	settle   *time.Timer
	misdrawn bool
	// With imu held: when this frame's resize last went to the holder, and the one that waits.
	lastSized time.Time
	sizeTimer *time.Timer
	// A size the holder was asked for and did not take: not asked for again.
	refused [2]uint16
	// What the frame is still to be told, and when it was last told anything.
	people      []personNote
	fixed       []byte
	lastNote    time.Time
	noteTimer   *time.Timer
	ended       bool
	exit        []byte
	release     func()
	vacate      func()
	tokens      float64
	lastCopy    time.Time
	userInputAt time.Time
	// The connection it came over.
	by           lease
	streamClosed bool
	// Frames of the screen in place of snapshots and output (termframes.go).
	fr frames
}

// TerminalStream is what the host is handed for a terminal attachment.
type TerminalStream = TermStream

func refused(err error) error {
	var re *resource.Error
	if errors.As(err, &re) {
		return re
	}
	return resource.Errorf(resource.ErrUnavailable, "terminal service is unavailable", err.Error())
}

// openStream subscribes and waits for the first snapshot, whose header is the terminal's size:
// what the attachment is told is what the holder said, never what was asked for. cols and
// rows are the size of a typist's frame, which is asked of the terminal first; a view's are
// not looked at.
func (m *Manager) openStream(ctx context.Context, id string, view bool, cols, rows uint16, guest, copies, follow bool, acquire func() (func(), func(), string)) (*TermStream, error) {
	subs, ok := m.terminals.(subscriber)
	if !ok {
		return nil, resource.Errorf(resource.ErrUnsupported, "this terminal service takes no attachments", "")
	}
	release, vacate, msg := acquire()
	if release == nil {
		return nil, resource.Errorf(resource.ErrUnavailable, "terminal attachment refused", msg)
	}
	s := &TermStream{m: m, id: id, view: view, guest: guest, copies: copies, follow: follow && !view, out: make(chan []byte, streamQueue), notes: make(chan []byte, noticeQueue),
		done: make(chan struct{}), sizeCh: make(chan struct{}, 1), release: release, vacate: vacate, asked: [2]uint16{cols, rows}, tokens: CopyBurst}
	// Only the owner's attachments are sent frames for now: reading frames of a very large or
	// very colourful screen can use up the terminal library's memory, and a guest must not be
	// able to make the owner's terminal start again empty. A guest's is answered as an engine
	// without frames answers, and the browser falls back to the byte stream by itself.
	if !guest {
		s.fr.ask(ctx, m)
	}
	deadline := time.Now().Add(firstSnapshot)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	first, err := s.subscribe(ctx, subs, deadline)
	if err == nil && s.fr.on && !view && (first.Cols != cols || first.Rows != rows) && m.maySize(s, true) {
		// Frames say their size: the frame's is asked for, and the frames that follow are
		// of the size that holds.
		_ = s.typ.Resize(cols, rows)
	} else if err == nil && !s.fr.on && !view && !m.hooks.viewAsTypist && (first.Cols != cols || first.Rows != rows) {
		// The terminal is at another size than this frame. The frame's is asked for, the
		// holder's word on it waited for, and the attachment begun again: its snapshot is
		// then one of the terminal at the size that holds, whichever that is.
		// A frame just opened is the window in use, as one typed in is.
		if m.maySize(s, true) {
			was := [2]uint16{first.Cols, first.Rows}
			s.presize(cols, rows, deadline)
			_ = s.sub.Close()
			first, err = s.subscribe(ctx, subs, deadline)
			// Refused: the terminal kept the size it had, not another typist's taken meanwhile.
			if err == nil && s.follow && was == [2]uint16{first.Cols, first.Rows} {
				s.tell(nil, wire.NoticeSizeOff)
			}
		}
	}
	if err != nil {
		if s.sub != nil {
			_ = s.sub.Close()
		}
		release()
		// The record may still say running: the reconciler learns what became of it.
		m.kickReconcile()
		return nil, err
	}
	_ = s.sub.SetReadDeadline(time.Time{})
	s.cols, s.rows = first.Cols, first.Rows
	if view {
		// The SYN reply tells a view its size; a following typist is told by tag 7.
		s.asked, s.told = [2]uint16{first.Cols, first.Rows}, [2]uint16{first.Cols, first.Rows}
	}
	s.mu.Lock()
	s.checkSizeLocked()
	s.mu.Unlock()
	m.addStream(s)
	go s.run(first)
	return s, nil
}

// subscribe makes the subscription and takes its first snapshot.
func (s *TermStream) subscribe(ctx context.Context, subs subscriber, deadline time.Time) (ptyholder.Event, error) {
	if s.fr.on {
		return s.subscribeFrames(ctx, deadline)
	}
	var err error
	if s.view && !s.m.hooks.viewAsTypist {
		s.sub, err = subs.View(ctx, s.id, s.guest)
	} else {
		if s.typ, err = subs.Type(ctx, s.id, s.guest); err == nil {
			s.sub = &s.typ.View
		}
	}
	if err != nil {
		s.sub = nil
		return ptyholder.Event{}, refused(err)
	}
	// A snapshot is passed on as the holder sends it, never held here whole.
	s.sub.Pieces()
	_ = s.sub.SetReadDeadline(deadline)
	ev, err := s.sub.Next()
	switch {
	case err != nil && ptyholder.CodeOf(err) == ptyholder.CodeNotFound:
		return ev, resource.NotFound()
	case err != nil && ptyholder.CodeOf(err) == ptyholder.CodeExhausted:
		return ev, resource.Errorf(resource.ErrUnavailable, "terminal attachment refused", attachLimitMsg)
	case err != nil:
		return ev, resource.Errorf(resource.ErrUnavailable, "terminal service is unavailable", err.Error())
	case ev.Kind != ptyholder.EventSnapshot:
		// A terminal whose shell has exited and whose screen is gone.
		return ev, resource.NotFound()
	}
	return ev, nil
}

// presize asks for a size on a subscription that is about to be given up, and reads it until
// the holder has said which size holds, or the wait is over. Nothing is assumed of the answer.
func (s *TermStream) presize(cols, rows uint16, deadline time.Time) {
	if s.typ == nil || s.typ.Resize(cols, rows) != nil {
		return
	}
	if d := time.Now().Add(sizeWait); d.Before(deadline) {
		deadline = d
	}
	_ = s.sub.SetReadDeadline(deadline)
	for {
		ev, err := s.sub.Next()
		if err != nil || ev.Kind == ptyholder.EventSize || ev.Kind == ptyholder.EventExit {
			return
		}
	}
}

func (s *TermStream) run(first ptyholder.Event) {
	defer s.finish()
	ev := first
	for {
		var err error
		switch ev.Kind {
		case ptyholder.EventSnapshot:
			var ok bool
			if ok, err = s.snapshot(ev); !ok && err == nil {
				return
			}
		case ptyholder.EventOutput:
			if !s.output(ev.Data) {
				return
			}
		case ptyholder.EventRows:
			if !s.frame(ev) {
				return
			}
		case ptyholder.EventRowsAnswer:
			if !s.answer(ev) {
				return
			}
		case ptyholder.EventBell:
			s.bell()
		case ptyholder.EventSize:
			if !s.sized(ev.Cols, ev.Rows) {
				return
			}
		case ptyholder.EventCopy:
			if !s.copied(ev.Data) {
				return
			}
		case ptyholder.EventExit:
			code := -1
			if ev.ExitCode != nil {
				code = *ev.ExitCode
			}
			fin := map[string]any{"exit_code": code}
			if ev.Signal != "" {
				fin["signal"] = ev.Signal
			}
			b, _ := json.Marshal(fin)
			s.mu.Lock()
			s.exit, s.ended = b, true
			s.mu.Unlock()
			s.m.kickReconcile()
			return
		}
		if err == nil {
			ev, err = s.sub.Next()
		}
		if err != nil {
			// The subscription was replaced by one made at the size the frame has: the
			// reader goes on with that one, whose first word is a snapshot.
			s.mu.Lock()
			next := s.next
			var colours *screen.PageColours
			if next != nil {
				s.typ, s.sub, s.next = next, &next.View, nil
				colours = s.colours
			}
			s.mu.Unlock()
			if colours != nil {
				// The page's colours go with it: the holder knows them by subscription.
				_ = next.Colours(*colours)
			}
			if next != nil {
				if ev, err = s.sub.Next(); err == nil {
					continue
				}
			}
			if !s.closed() && s.m.terminalGone(s.id, s.guest) {
				// The holder is gone with its terminals, or it ended this one: the frame is
				// told once, as the stream's last DAT. A subscription that broke for another
				// reason only ends the stream, and the frame attaches again.
				s.mu.Lock()
				s.ended = true
				s.mu.Unlock()
				if p, err := wire.EncodeNotice([]wire.NoticeItem{{Kind: wire.NoticeLost}}); err == nil {
					s.push(p)
				}
			}
			s.m.kickReconcile()
			return
		}
	}
}

func (s *TermStream) closed() bool {
	select {
	case <-s.done:
		return true
	default:
		return false
	}
}

// push hands one DAT to the connection, waiting while it has not taken the ones before.
func (s *TermStream) push(p []byte) bool {
	select {
	case s.out <- p:
		return true
	case <-s.done:
		return false
	}
}

// snapshotEnd is when a guest's browser has to have taken a snapshot of n bytes whole. The
// owner's has no such time: several tabs that come back over a slow line share it, and each
// is slow without fault. It is zero.
func (s *TermStream) snapshotEnd(n int) time.Time {
	if !s.guest {
		return time.Time{}
	}
	first, rate := snapshotStall, int64(snapshotRate)
	if h := s.m.hooks; h.snapshotFirst > 0 {
		first, rate = h.snapshotFirst, h.snapshotRate
	}
	return time.Now().Add(first + time.Duration(n)*time.Second/time.Duration(rate))
}

// pushWithin is push for a piece of a snapshot: it gives up when the connection has taken
// nothing for snapshotStall, and at end, where there is one, however much it has taken.
func (s *TermStream) pushWithin(p []byte, end time.Time) bool {
	stall := snapshotStall
	if s.m.hooks.snapshotStall > 0 {
		stall = s.m.hooks.snapshotStall
	}
	if !end.IsZero() {
		stall = min(stall, time.Until(end))
	}
	t := time.NewTimer(stall)
	defer t.Stop()
	select {
	case s.out <- p:
		return true
	case <-s.done:
		return false
	case <-t.C:
		return false
	}
}

// tell has the frame told something, outside the terminal's grid. It never waits. What is to
// be told is gathered, and sent as one notice no more often than the frame shows one, with
// who can now type first: nothing a guest can cause puts that line aside.
func (s *TermStream) tell(people []personNote, fixed ...byte) {
	if s.closed() {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tellLocked(people)
	for _, k := range fixed {
		if !slices.Contains(s.fixed, k) {
			s.fixed = append(s.fixed, k)
		}
	}
	// What one event has to say comes in pieces: they are gathered for a moment.
	if s.noteTimer == nil {
		s.noteTimer = time.AfterFunc(noticeSettle, s.noticeTick)
	}
}

func (s *TermStream) noticeTick() {
	s.mu.Lock()
	s.noteTimer = nil
	s.mu.Unlock()
	s.flushNotice()
}

func (s *TermStream) noticeGap() time.Duration {
	if s.m != nil && s.m.hooks.noticeEvery > 0 {
		return s.m.hooks.noticeEvery
	}
	return noticeEvery
}

func (s *TermStream) flushNotice() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.people)+len(s.fixed) == 0 || s.streamClosed {
		return
	}
	again := func(d time.Duration) {
		if s.noteTimer == nil {
			s.noteTimer = time.AfterFunc(d, s.noticeTick)
		}
	}
	if wait := s.noticeGap() - time.Since(s.lastNote); wait > 0 {
		again(wait)
		return
	}
	// The connection has not taken the ones before: this one waits, and changes meanwhile.
	// Nothing but this sends here, so one that finds room has it.
	if len(s.notes) == cap(s.notes) {
		again(time.Second)
		return
	}
	if items := s.noticeLocked(); len(items) > 0 {
		p, err := wire.EncodeNotice(items)
		if err != nil {
			log.Printf("resources: %s: a notice that is none: %v", s.id, err)
			return
		}
		s.notes <- p
		s.lastNote = time.Now()
	}
	if len(s.people)+len(s.fixed) > 0 {
		again(s.noticeGap())
	}
}

// With mu held. A typist whose frame is not at the terminal's size is told so once the
// difference has lasted (one that follows shows it, and is not), and is from then on taken to
// be drawn at another's size.
func (s *TermStream) checkSizeLocked() {
	if s.view || s.typ == nil {
		return
	}
	if s.asked == [2]uint16{s.cols, s.rows} {
		// Taken after all: an answer to an earlier size can come first. A frame drawn
		// wrongly until now is drawn afresh when it is next typed in.
		s.refused = [2]uint16{}
		if s.settle != nil {
			s.settle.Stop()
			s.settle = nil
		}
		return
	}
	if s.settle != nil || s.misdrawn {
		return
	}
	s.settle = time.AfterFunc(sizeSettle, func() {
		s.mu.Lock()
		s.settle = nil
		off := s.asked != [2]uint16{s.cols, s.rows} && !s.misdrawn
		if off {
			s.misdrawn = true
		}
		s.mu.Unlock()
		if off && !s.follow {
			s.tell(nil, wire.NoticeSizeOff)
		}
	})
}

// A view, and a typist that follows, is told the terminal's size before whatever is drawn at
// it; any other typist's frame keeps the size it has.
func (s *TermStream) sized(cols, rows uint16) bool {
	s.mu.Lock()
	s.cols, s.rows = cols, rows
	if s.view {
		s.asked = [2]uint16{cols, rows}
	}
	s.checkSizeLocked()
	tell := (s.view || s.follow) && s.told != [2]uint16{cols, rows}
	if tell {
		s.told = [2]uint16{cols, rows}
	}
	s.mu.Unlock()
	select {
	case s.sizeCh <- struct{}{}:
	default:
	}
	if !tell {
		return true
	}
	return s.push(wire.EncodeSize(cols, rows))
}

// Follows says that this attachment's frame is told the terminal's size and draws at it.
func (s *TermStream) Follows() bool { return s.follow }

// A snapshot is passed on piece by piece as the holder sends it and the browser takes it, so
// what an attachment holds here is a piece, whatever the snapshot's size: the holder keeps the
// rest, within its own bounds, and no attachment waits for another's. A browser that takes
// none of it for snapshotStall has its attachment ended, and so has a guest's that is slower
// over the whole than snapshotEnd allows. err is the subscription's: one that broke in the
// middle is handled as any other that breaks, and the frame, which ends a snapshot left open
// at the next one's begin or at the stream's end, is never left drawing a half.
func (s *TermStream) snapshot(ev ptyholder.Event) (ok bool, err error) {
	end := s.snapshotEnd(ev.Size)
	if !s.sized(ev.Cols, ev.Rows) || !s.pushWithin(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotBegin}), end) {
		return false, nil
	}
	for left := ev.Size; left > 0; {
		// Gathered whole where the holder does not keep a guest's apart (see GuestWhole).
		p := ev
		if s.sub.Streams() {
			if p, err = s.sub.Next(); err != nil {
				return false, err
			}
			if p.Kind != ptyholder.EventSnapshotPiece || len(p.Data) > left {
				return false, nil
			}
		}
		left -= len(p.Data)
		if len(p.Data) == 0 {
			return false, nil
		}
		for text := p.Data; len(text) > 0; {
			n := min(len(text), wire.MaxSnapshotChunk-wire.SnapshotHead)
			if !s.pushWithin(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotChunk, Text: text[:n]}), end) {
				return false, nil
			}
			text = text[n:]
		}
	}
	if !s.pushWithin(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotEnd}), end) {
		return false, nil
	}
	// The frame ends whatever a snapshot left open and starts the output between sequences.
	s.vt, s.copyHeld = vtparse.Tracker{}, nil
	if ev.Held {
		// The screen as it stood before a string the program has not ended. Nothing follows
		// until it has, so the frame is told why nothing moves.
		s.tell(nil, wire.NoticeHeld)
	}
	return true, nil
}

func (s *TermStream) stdout(p []byte) bool {
	for len(p) > 0 {
		n := min(len(p), maxOutput)
		d := make([]byte, 1+n)
		d[0] = tagStdout
		copy(d[1:], p[:n])
		if !s.push(d) {
			return false
		}
		p = p[n:]
	}
	return true
}

func (s *TermStream) output(p []byte) bool {
	s.vt.Feed(p)
	return s.stdout(p) && s.spliceCopy()
}

// copied is a text the terminal's program asked to put on the clipboard, which the holder
// took out of the output. It goes to the frame, as the one sequence the frame takes for a
// copy, only where the engine's rule for copies allows: an attachment of the owner's that can
// type and asked for copies, which was typed in a moment ago, while no guest can type, and no
// more often than the frame writes them. Otherwise it is dropped here and reaches no one.
func (s *TermStream) copied(text []byte) bool {
	now := time.Now()
	if !s.m.hooks.noCopyPolicy {
		if !s.copies || s.m.copiesPaused(s.id) {
			return true
		}
		s.mu.Lock()
		window := time.Duration(CopyInputWindow)
		if s.m.hooks.copyWindow > 0 {
			window = s.m.hooks.copyWindow
		}
		recent := !s.userInputAt.IsZero() && now.Sub(s.userInputAt) <= window
		if !s.lastCopy.IsZero() {
			s.tokens = min(CopyBurst, s.tokens+now.Sub(s.lastCopy).Seconds()*CopyRate)
		}
		s.lastCopy = now
		// Word of a copy too long to take costs nothing of what copies are allowed: the
		// holder passes on one in a while.
		tooLong := len(text) == 0
		ok := recent && (tooLong || s.tokens >= 1)
		if ok && !tooLong {
			s.tokens--
		}
		s.mu.Unlock()
		if !ok {
			return true
		}
	}
	if len(text) == 0 {
		// A copy too long to take: a stream of frames says so, the output has no way to.
		return !s.fr.on || s.push(wire.EncodeFramesCopyTooLong())
	}
	if len(text) > osc52.MaxText || !utf8.Valid(text) {
		return true
	}
	if s.fr.on {
		return s.copyFrames(text)
	}
	s.copyHeld, s.copyAt = osc52.Set(base64.StdEncoding.AppendEncode(nil, text)), now
	return s.spliceCopy()
}

// spliceCopy puts a copy that waited into the output once the frame's parser stands
// between sequences there; one that waited too long is dropped.
func (s *TermStream) spliceCopy() bool {
	if s.copyHeld == nil {
		return true
	}
	if time.Since(s.copyAt) > copyHold {
		s.copyHeld = nil
		return true
	}
	if !s.vt.Ground() {
		return true
	}
	seq := s.copyHeld
	s.copyHeld = nil
	return s.stdout(seq)
}

func (s *TermStream) finish() {
	s.mu.Lock()
	// From here no new subscription is taken for this attachment.
	s.streamClosed = true
	sub, next := s.sub, s.next
	s.next = nil
	if s.settle != nil {
		s.settle.Stop()
	}
	if s.coloursWait != nil {
		s.coloursWait.Stop()
	}
	if s.noteTimer != nil {
		s.noteTimer.Stop()
	}
	s.mu.Unlock()
	_ = sub.Close()
	if next != nil {
		_ = next.Close()
	}
	s.m.dropStream(s)
	// One line for each attachment that ends, whoever ended it: what an operator, and a
	// test, reads to know the machine let go.
	log.Printf("resources: %s: attachment ended", s.id)
	close(s.out)
	s.once.Do(func() { close(s.done) })
	s.mu.Lock()
	release := s.release
	s.release = nil
	s.mu.Unlock()
	if release != nil {
		release()
	}
}

// EndedItself says whether the attachment ended of itself, as when its shell exited or its
// terminal went, rather than by a Close: what it made last is still to be handed on.
func (s *TermStream) EndedItself() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ended
}

// NextDAT is the next DAT payload for the connection, tag first; io.EOF when the attachment
// has ended. A notice goes between two other DATs, never inside a snapshot. What was made
// before a Close and not yet taken is not handed on; what a stream that ended by itself made
// last is.
func (s *TermStream) NextDAT() ([]byte, error) {
	var notes <-chan []byte
	if !s.inSnap {
		notes = s.notes
	}
	var p []byte
	var ok bool
	select {
	case p = <-notes:
		return p, nil
	case p, ok = <-s.out:
	case <-s.done:
		select {
		case p, ok = <-s.out:
		default:
		}
		if !ok || !s.EndedItself() {
			return nil, io.EOF
		}
	}
	if !ok {
		return nil, io.EOF
	}
	if len(p) >= wire.SnapshotHead && p[0] == wire.TagSnapshot {
		s.inSnap = p[1] != wire.SnapshotEnd
	}
	return p, nil
}

// Size is the terminal's own size, as the holder last said it.
func (s *TermStream) Size() (cols, rows uint16) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cols, s.rows
}

// CarriesCopies says whether a program's copies come on this attachment.
func (s *TermStream) CarriesCopies() bool { return s.copies }

func (s *TermStream) typist() *ptyholder.Typist {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.next != nil {
		return s.next
	}
	return s.typ
}

// Write is input, as typed. On a view attachment there is nothing to send it with.
func (s *TermStream) Write(p []byte) (int, error) {
	if s.closed() {
		return 0, io.ErrClosedPipe
	}
	if s.typist() == nil {
		return len(p), nil
	}
	s.imu.Lock()
	defer s.imu.Unlock()
	if userInput(p) {
		s.mu.Lock()
		s.userInputAt = time.Now()
		s.mu.Unlock()
		s.reassert(true)
	}
	if err := s.typist().Input(p); err != nil {
		return 0, io.ErrClosedPipe
	}
	return len(p), nil
}

// Resize asks the holder for a size and assumes nothing: the size that holds comes back as an
// event. The host has clamped it; one out of range is dropped here all the same.
func (s *TermStream) Resize(cols, rows uint16) {
	if s.typist() == nil || s.closed() || cols < 2 || cols > 1000 || rows < 2 || rows > 1000 {
		return
	}
	s.imu.Lock()
	defer s.imu.Unlock()
	// The typist is taken with imu held: a reassert that held it meanwhile may have closed the
	// one there was, and a size sent on that would be lost while counting as sent.
	t := s.typist()
	s.mu.Lock()
	s.asked, s.refused = [2]uint16{cols, rows}, [2]uint16{}
	misdrawn := s.misdrawn
	s.checkSizeLocked()
	s.mu.Unlock()
	if misdrawn {
		s.reassert(false)
		return
	}
	// Where the terminal is not this frame's to size, the frame is at a size that is not the
	// terminal's, is told so, and takes it when it is next typed in.
	if !s.m.maySize(s, false) {
		return
	}
	// A frame's own resizes reach the terminal no more often than resizeEvery; the last one
	// asked for is the one that is applied.
	if wait := resizeEvery - time.Since(s.lastSized); wait > 0 {
		if s.sizeTimer == nil {
			s.sizeTimer = time.AfterFunc(wait, func() {
				s.imu.Lock()
				s.sizeTimer = nil
				s.mu.Lock()
				asked := s.asked
				s.mu.Unlock()
				s.imu.Unlock()
				s.Resize(asked[0], asked[1])
			})
		}
		return
	}
	s.lastSized = time.Now()
	_ = t.Resize(cols, rows)
}

// reassert, with imu held, is what a typist that was drawn at another's size does when it is
// used again: the window in use is the one the terminal is sized for. Its size is asked for,
// the holder's word waited for, and the attachment given a new subscription, whose snapshot
// draws the frame afresh at that size. Bounded for each terminal (reassertGap): until the
// next turn the frame stays as it is, and what is typed goes through all the same.
func (s *TermStream) reassert(typing bool) {
	if s.fr.on {
		// Frames are always of the terminal's own size: nothing is drawn wrongly.
		return
	}
	s.mu.Lock()
	t, asked, misdrawn := s.typ, s.asked, s.misdrawn && s.next == nil && s.asked != s.refused
	was := [2]uint16{s.cols, s.rows}
	s.mu.Unlock()
	subs, ok := s.m.terminals.(subscriber)
	if !misdrawn || t == nil || !ok || !s.m.maySize(s, typing) {
		return
	}
	// A size the holder does not take is asked for once: what is typed after it does not
	// wait for it again.
	refuse := func() {
		s.mu.Lock()
		s.refused = asked
		kept := was == [2]uint16{s.cols, s.rows}
		s.mu.Unlock()
		// Refused: the terminal kept the size it had, not another typist's taken meanwhile.
		if s.follow && kept {
			s.tell(nil, wire.NoticeSizeOff)
		}
	}
	select {
	case <-s.sizeCh:
	default:
	}
	if t.Resize(asked[0], asked[1]) != nil {
		refuse()
		return
	}
	held, answered := false, false
	for wait := time.After(sizeWait); !held; {
		s.mu.Lock()
		held = asked == [2]uint16{s.cols, s.rows}
		s.mu.Unlock()
		if held {
			break
		}
		if answered {
			// The holder's word on it is another size: it kept what it had.
			refuse()
			return
		}
		select {
		case <-s.sizeCh:
			answered = true
		case <-wait:
			refuse()
			return
		case <-s.done:
			return
		}
	}
	// Nothing typed on the old subscription is left behind in it.
	for end := time.Now().Add(inputDrain); t.Pending() > 0 && time.Now().Before(end); {
		time.Sleep(2 * time.Millisecond)
	}
	ctx, cancel := context.WithTimeout(context.Background(), sizeWait)
	defer cancel()
	nt, err := subs.Type(ctx, s.id, s.guest)
	if err != nil {
		return
	}
	nt.Pieces()
	s.mu.Lock()
	if s.streamClosed {
		s.mu.Unlock()
		_ = nt.Close()
		return
	}
	s.next, s.misdrawn = nt, false
	s.mu.Unlock()
	_ = t.Close()
}

// Close ends the attachment and nothing else: the terminal and its shell stay.
func (s *TermStream) Close() error {
	s.once.Do(func() { close(s.done) })
	s.mu.Lock()
	s.streamClosed = true
	sub, next := s.sub, s.next
	s.mu.Unlock()
	if next != nil {
		_ = next.Close()
	}
	err := sub.Close()
	// The place under the cap is given back now, with the subscription closed, so that one
	// opened at once after this is not refused while the pump is still winding down.
	if s.vacate != nil {
		s.vacate()
	}
	return err
}

func (s *TermStream) Done() <-chan struct{} { return s.done }

// Exit is the stream's last word when the shell has exited, nil when the attachment ended
// for any other reason.
func (s *TermStream) Exit() []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.exit
}

func (m *Manager) addStream(s *TermStream) {
	m.tsMu.Lock()
	defer m.tsMu.Unlock()
	if m.tstreams[s.id] == nil {
		m.tstreams[s.id] = map[*TermStream]struct{}{}
	}
	m.tstreams[s.id][s] = struct{}{}
}

func (m *Manager) dropStream(s *TermStream) {
	m.tsMu.Lock()
	defer m.tsMu.Unlock()
	delete(m.tstreams[s.id], s)
	if len(m.tstreams[s.id]) == 0 {
		delete(m.tstreams, s.id)
		delete(m.sizing, s.id)
	}
}

func (m *Manager) streamsOf(id string) []*TermStream {
	m.tsMu.Lock()
	defer m.tsMu.Unlock()
	out := make([]*TermStream, 0, len(m.tstreams[id]))
	for s := range m.tstreams[id] {
		out = append(out, s)
	}
	return out
}

func (m *Manager) reassertGap() time.Duration {
	if m.hooks.reassertGap > 0 {
		return m.hooks.reassertGap
	}
	return reassertGap
}

// maySize is the one rule for who sizes a terminal, whichever way a frame asks: a resize, a
// new attachment of another size, or a frame drawn at another's size that is typed in again.
// With no one else typing there, it may: nobody's frame is put wrong by it. With another
// typist attached the terminal is one attachment's to size at a time. That one sizes it as it
// likes. Another takes it over no sooner than reassertGap after it was last taken over; a
// frame that was just opened or is being typed in (typing) may then, and one that only
// resizes may not while another was typed in within sizeInUse: the window in use wins.
func (m *Manager) maySize(s *TermStream, typing bool) bool {
	m.tsMu.Lock()
	defer m.tsMu.Unlock()
	now := time.Now()
	others, inUse := false, false
	for t := range m.tstreams[s.id] {
		// An attachment that has ended, and is not yet dropped, types no more: its turn is
		// over, and the terminal is not to wait out its gap.
		if t == s || t.view || t.closed() {
			continue
		}
		others = true
		t.mu.Lock()
		if !t.userInputAt.IsZero() && now.Sub(t.userInputAt) < sizeInUse {
			inUse = true
		}
		t.mu.Unlock()
	}
	turn, had := m.sizing[s.id]
	if had && turn.s != s && turn.s.closed() {
		had = false
	}
	if !others || (had && turn.s == s) {
		if !had || turn.s != s {
			m.sizing[s.id] = sizeTurn{s: s, at: turn.at}
		}
		return true
	}
	if (had && now.Sub(turn.at) < m.reassertGap()) || (inUse && !typing) {
		return false
	}
	m.sizing[s.id] = sizeTurn{s: s, at: now}
	return true
}

// Whose the terminal is to size, and since when.
type sizeTurn struct {
	s  *TermStream
	at time.Time
}

// terminalGone asks the holder whether the terminal is still there to attach to. No answer,
// or no such terminal, is gone. It asks for whoever's attachment it is (guest), and takes no
// more of the snapshot than its header.
func (m *Manager) terminalGone(id string, guest bool) bool {
	subs, ok := m.terminals.(subscriber)
	if !ok {
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), sizeWait)
	defer cancel()
	v, err := subs.View(ctx, id, guest)
	if err != nil {
		return true
	}
	defer v.Close()
	v.Pieces()
	_ = v.SetReadDeadline(time.Now().Add(sizeWait))
	ev, err := v.Next()
	if errors.Is(err, ptyholder.ErrGuestWhole) {
		return false
	}
	return err != nil || ev.Kind != ptyholder.EventSnapshot
}
