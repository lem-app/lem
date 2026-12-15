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
	"sync"
	"time"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/engine/resources/internal/osc52"
	"github.com/lem-app/lem/internal/engine/resources/internal/vtparse"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// subscriber is what the manager asks of the terminal service beyond a provider's operations:
// a terminal is reached by a subscription, and which kind is the whole of what the attachment
// may do.
type subscriber interface {
	View(ctx context.Context, id string) (*ptyholder.View, error)
	Type(ctx context.Context, id string) (*ptyholder.Typist, error)
}

const (
	tagStdout byte = 1
	// A DAT of output carries one tag byte and at most this much of what the program wrote.
	maxOutput = wire.MaxSnapshotChunk - 1
	// The first snapshot of an attachment: a program in the middle of a long string keeps a
	// new subscriber waiting a quarter of a second, and a screen at its bound takes a while to
	// describe itself.
	firstSnapshot = 10 * time.Second
	// DATs made and not yet taken by the connection. Small: past it the holder's connection
	// is left unread, which is how the holder learns this browser's pace.
	streamQueue = 8
	// Notices waiting for the connection; one more is dropped.
	noticeQueue = 4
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
	m    *Manager
	id   string
	view bool
	// Not the owner's.
	guest bool
	// The owner's, typing, and it asked for the program's copies.
	copies bool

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
	cols, rows   uint16
	asked        [2]uint16
	sizeCh       chan struct{}
	settle       *time.Timer
	misdrawn     bool
	ended        bool
	exit         []byte
	release      func()
	tokens       float64
	lastCopy     time.Time
	userInputAt  time.Time
	streamClosed bool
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
func (m *Manager) openStream(ctx context.Context, id string, view bool, cols, rows uint16, guest, copies bool, acquire func() (func(), string)) (*TermStream, error) {
	subs, ok := m.terminals.(subscriber)
	if !ok {
		return nil, resource.Errorf(resource.ErrUnsupported, "this terminal service takes no attachments", "")
	}
	release, msg := acquire()
	if release == nil {
		return nil, resource.Errorf(resource.ErrUnavailable, "terminal attachment refused", msg)
	}
	s := &TermStream{m: m, id: id, view: view, guest: guest, copies: copies, out: make(chan []byte, streamQueue), notes: make(chan []byte, noticeQueue),
		done: make(chan struct{}), sizeCh: make(chan struct{}, 1), release: release, asked: [2]uint16{cols, rows}, tokens: CopyBurst}
	deadline := time.Now().Add(firstSnapshot)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	first, err := s.subscribe(ctx, subs, deadline)
	if err == nil && !view && !m.hooks.viewAsTypist && (first.Cols != cols || first.Rows != rows) {
		// The terminal is at another size than this frame. The frame's is asked for, the
		// holder's word on it waited for, and the attachment begun again: its snapshot is
		// then one of the terminal at the size that holds, whichever that is.
		if m.mayReassert(s) {
			s.presize(cols, rows, deadline)
			_ = s.sub.Close()
			first, err = s.subscribe(ctx, subs, deadline)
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
		s.asked = [2]uint16{first.Cols, first.Rows}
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
	var err error
	if s.view && !s.m.hooks.viewAsTypist {
		s.sub, err = subs.View(ctx, s.id)
	} else {
		if s.typ, err = subs.Type(ctx, s.id); err == nil {
			s.sub = &s.typ.View
		}
	}
	if err != nil {
		s.sub = nil
		return ptyholder.Event{}, refused(err)
	}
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
		switch ev.Kind {
		case ptyholder.EventSnapshot:
			if !s.snapshot(ev) {
				return
			}
		case ptyholder.EventOutput:
			if !s.output(ev.Data) {
				return
			}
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
		var err error
		if ev, err = s.sub.Next(); err != nil {
			// The subscription was replaced by one made at the size the frame has: the
			// reader goes on with that one, whose first word is a snapshot.
			s.mu.Lock()
			next := s.next
			if next != nil {
				s.typ, s.sub, s.next = next, &next.View, nil
			}
			s.mu.Unlock()
			if next != nil {
				if ev, err = s.sub.Next(); err == nil {
					continue
				}
			}
			if !s.closed() {
				// The holder ended the subscription, or is gone with its terminals: the
				// frame is told once, as the stream's last DAT.
				s.mu.Lock()
				s.ended = true
				s.mu.Unlock()
				if p, err := wire.EncodeNotice([]wire.NoticeItem{{Kind: wire.NoticeLost}}); err == nil {
					s.push(p)
				}
				s.m.kickReconcile()
			}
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

// Notice tells the frame something, outside the terminal's grid. It never waits: a frame
// that takes nothing misses notices, not the engine its goroutine.
func (s *TermStream) Notice(items ...wire.NoticeItem) {
	p, err := wire.EncodeNotice(items)
	if err != nil || s.closed() {
		return
	}
	select {
	case s.notes <- p:
	default:
	}
}

// With mu held. A typist whose frame is not at the terminal's size is told so once the
// difference has lasted, and is from then on taken to be drawn wrongly.
func (s *TermStream) checkSizeLocked() {
	if s.view || s.typ == nil {
		return
	}
	if s.asked == [2]uint16{s.cols, s.rows} {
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
		if off {
			s.Notice(wire.NoticeItem{Kind: wire.NoticeSizeOff})
		}
	})
}

// A view is told the terminal's size before whatever is drawn at it; a typist's frame keeps
// the size it has.
func (s *TermStream) sized(cols, rows uint16) bool {
	s.mu.Lock()
	same := s.cols == cols && s.rows == rows
	s.cols, s.rows = cols, rows
	if s.view {
		s.asked = [2]uint16{cols, rows}
	}
	s.checkSizeLocked()
	s.mu.Unlock()
	select {
	case s.sizeCh <- struct{}{}:
	default:
	}
	if same || !s.view {
		return true
	}
	return s.push(wire.EncodeSize(cols, rows))
}

func (s *TermStream) snapshot(ev ptyholder.Event) bool {
	if !s.sized(ev.Cols, ev.Rows) || !s.push(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotBegin})) {
		return false
	}
	for text := ev.Data; len(text) > 0; {
		n := min(len(text), wire.MaxSnapshotChunk-wire.SnapshotHead)
		if !s.push(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotChunk, Text: text[:n]})) {
			return false
		}
		text = text[n:]
	}
	if !s.push(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotEnd})) {
		return false
	}
	// The frame ends whatever a snapshot left open and starts the output between sequences.
	s.vt, s.copyHeld = vtparse.Tracker{}, nil
	if ev.Held {
		// The screen as it stood before a string the program has not ended. Nothing follows
		// until it has, so the frame is told why nothing moves.
		p, err := wire.EncodeNotice([]wire.NoticeItem{{Kind: wire.NoticeHeld}})
		return err != nil || s.push(p)
	}
	return true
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
		recent := !s.userInputAt.IsZero() && now.Sub(s.userInputAt) <= CopyInputWindow
		if !s.lastCopy.IsZero() {
			s.tokens = min(CopyBurst, s.tokens+now.Sub(s.lastCopy).Seconds()*CopyRate)
		}
		s.lastCopy = now
		ok := recent && s.tokens >= 1
		if ok {
			s.tokens--
		}
		s.mu.Unlock()
		if !ok {
			return true
		}
	}
	if len(text) == 0 || len(text) > osc52.MaxText || !utf8.Valid(text) {
		return true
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
	sub, next := s.sub, s.next
	s.next = nil
	if s.settle != nil {
		s.settle.Stop()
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

func (s *TermStream) endedItself() bool {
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
		if !ok || !s.endedItself() {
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
		s.reassert()
	}
	if err := s.typist().Input(p); err != nil {
		return 0, io.ErrClosedPipe
	}
	return len(p), nil
}

// Resize asks the holder for a size and assumes nothing: the size that holds comes back as an
// event. The host has clamped it; one out of range is dropped here all the same.
func (s *TermStream) Resize(cols, rows uint16) {
	t := s.typist()
	if t == nil || s.closed() || cols < 2 || cols > 1000 || rows < 2 || rows > 1000 {
		return
	}
	s.imu.Lock()
	defer s.imu.Unlock()
	s.mu.Lock()
	s.asked = [2]uint16{cols, rows}
	misdrawn := s.misdrawn
	s.checkSizeLocked()
	s.mu.Unlock()
	if misdrawn {
		s.reassert()
		return
	}
	_ = t.Resize(cols, rows)
}

// reassert, with imu held, is what a typist that was drawn at another's size does when it is
// used again: the window in use is the one the terminal is sized for. Its size is asked for,
// the holder's word waited for, and the attachment given a new subscription, whose snapshot
// draws the frame afresh at that size. Bounded for each terminal (reassertGap): until the
// next turn the frame stays as it is, and what is typed goes through all the same.
func (s *TermStream) reassert() {
	s.mu.Lock()
	t, asked, misdrawn := s.typ, s.asked, s.misdrawn && s.next == nil
	s.mu.Unlock()
	subs, ok := s.m.terminals.(subscriber)
	if !misdrawn || t == nil || !ok || !s.m.mayReassert(s) {
		return
	}
	select {
	case <-s.sizeCh:
	default:
	}
	if t.Resize(asked[0], asked[1]) != nil {
		return
	}
	held := false
	for wait := time.After(sizeWait); !held; {
		s.mu.Lock()
		held = asked == [2]uint16{s.cols, s.rows}
		s.mu.Unlock()
		if held {
			break
		}
		select {
		case <-s.sizeCh:
		case <-wait:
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
	nt, err := subs.Type(ctx, s.id)
	if err != nil {
		return
	}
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
	return sub.Close()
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
		delete(m.reasserted, s.id)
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

// mayReassert says whether the terminal may now be sized for this attachment, which found it
// at another size. With no one else typing there it may: nobody's frame is put wrong by it.
// With another typist attached it takes the terminal's one turn in reassertGap, so that two
// frames of different sizes cannot have the terminal sized, and themselves drawn again, back
// and forth faster than that.
func (m *Manager) mayReassert(s *TermStream) bool {
	m.tsMu.Lock()
	defer m.tsMu.Unlock()
	others := false
	for t := range m.tstreams[s.id] {
		if t != s && !t.view {
			others = true
		}
	}
	if !others {
		return true
	}
	now := time.Now()
	if last, ok := m.reasserted[s.id]; ok && now.Sub(last) < m.reassertGap() {
		return false
	}
	m.reasserted[s.id] = now
	return true
}
