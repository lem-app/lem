// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"encoding/json"
	"io"
	"net"
	"sync"
	"time"
)

// Frames of the screen, ready to draw, in place of a snapshot and the output after it: a
// subscription that asks for them (helloMsg.Rows) is sent the rows that changed since the last
// frame it was sent, as fast as its browser draws them and its link takes them, and never
// queued behind either.
//
// The data channel the engine passes them on is reliable and ordered, so a frame builds on the
// last one sent, not the last the browser said it drew. Several may be on their way:
//
//   - A frame made after the subscriber's typist typed goes at once, past every bound below:
//     it carries the key's echo.
//   - Otherwise one a draw, as often as the browser says it draws (at most 240 a second for the
//     owner, 30 for a guest); what changes in between is merged into the next.
//   - What is on its way is bounded in bytes: one and a quarter times what the acks took in the
//     last round trip, and never less than 64 KiB (16 KiB for a guest), never more than 8 MiB
//     (1 MiB): the link's own pace, learnt from the acks, with room to grow.
//   - And in age: nothing more goes while the oldest frame not yet drawn is older than the
//     shortest round trip seen and 100 ms. A slow link sees fewer frames, never a queue.
//   - A guest is sent a whole screen at most twice a second.
//
// An ack names a frame on its way, later than the last ack: anything else is counted, and a
// subscription that sends many is ended.

// framer is a screen that makes frames: screen.Screen is one. Its frames may be asked for
// from any goroutine, at the same time as it takes output.
type framer interface {
	FrameWith(epoch, since uint64, fresh, digest bool) (frame []byte, seq uint64, err error)
	FrameWhole(epoch, have uint64, digest bool) (frame []byte, seq uint64, err error)
	Again() time.Duration
	Whole(epoch, since uint64) bool
	Epoch() uint64
}

const (
	rowsDrawOwner   = time.Second / 240
	rowsDrawGuest   = time.Second / 30
	rowsDrawSlowest = time.Second
	rowsFlightLeast = 64 << 10
	rowsFlightMost  = 8 << 20
	rowsGuestLeast  = 16 << 10
	rowsGuestMost   = 1 << 20
	rowsAgeSlack    = 100 * time.Millisecond
	rowsEchoFor     = time.Second
	rowsGuestKeys   = 2
	rowsBadAcks     = 64
	// Frames on their way past which not even an echo goes: one that types and never acks
	// is sent no more.
	rowsFlightFrames = 64
	// A whole frame asked for (rowsAckMsg.Whole) is sent no more often than this.
	rowsWholeEvery = 2 * time.Second
	// Each subscriber is sent the digest of its rows at least this often while frames go.
	rowsDigestEvery = time.Second
)

type flown struct {
	seq   uint64
	bytes int
	at    time.Time
}

// rowPump is one subscription's frames: what it was sent and what of that was drawn. Its
// fields are the subscription's writer's, and its acks' and keys' under the term's mu.
type rowPump struct {
	// making is held while a frame is made, which may wait for the screen; mu only for
	// what keys and acks change, never while the screen is asked.
	making sync.Mutex
	mu     sync.Mutex
	guest  bool
	// The frame the browser holds when the subscription began, and the last one sent, of
	// the screen numbered epoch.
	epoch, sent uint64
	// Nothing is sent yet: the first frame goes even when nothing changed.
	first bool
	// The browser asked for a whole frame, and when one was last sent for that.
	whole   bool
	wholeAt time.Time
	// When a frame last carried the digest of the subscriber's rows.
	digestAt time.Time
	// On its way, oldest first.
	flight   []flown
	inFlight int
	// The shortest round trip seen, and what acks took lately.
	rttMin time.Duration
	acked  []flown
	draw   time.Duration
	last   time.Time
	// The typist typed: the next frame is its echo.
	echo time.Time
	keys []time.Time
	// A frame being written, the pieces left of it.
	pieces [][]byte
	bad    int
	// The shell exited: no frame is made but the last.
	ended   bool
	lastAck uint64
}

func newRowPump(guest bool, epoch, from uint64) *rowPump {
	p := &rowPump{guest: guest, epoch: epoch, sent: from, first: true, draw: time.Second / 60, rttMin: time.Hour}
	if guest {
		p.draw = rowsDrawGuest
	}
	return p
}

// typed arms the echo: the frame made next goes at once.
func (p *rowPump) typed(now time.Time) {
	p.mu.Lock()
	p.echo = now
	p.mu.Unlock()
}

// ack takes the browser's word that it drew frame seq. False when the subscription has sent
// too many acks that name no frame on its way.
func (p *rowPump) ack(m rowsAckMsg, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if m.Seq <= p.lastAck || m.Seq > p.sent || len(p.flight) == 0 || m.Seq < p.flight[0].seq {
		p.bad++
		return p.bad <= rowsBadAcks
	}
	p.lastAck = m.Seq
	if m.Whole && now.Sub(p.wholeAt) >= rowsWholeEvery {
		p.whole, p.wholeAt = true, now
	}
	for len(p.flight) > 0 && p.flight[0].seq <= m.Seq {
		f := p.flight[0]
		p.flight = p.flight[1:]
		p.inFlight -= f.bytes
		p.rttMin = min(p.rttMin, now.Sub(f.at))
		p.acked = append(p.acked, flown{bytes: f.bytes, at: now})
	}
	if m.Draw > 0 {
		least := rowsDrawOwner
		if p.guest {
			least = rowsDrawGuest
		}
		p.draw = min(max(time.Duration(m.Draw)*time.Millisecond, least), rowsDrawSlowest)
	}
	return true
}

// limit is the most that may be on its way.
func (p *rowPump) limit(now time.Time) int {
	rtt := p.rttMin
	if rtt == time.Hour {
		rtt = 0
	}
	keep := p.acked[:0]
	took := 0
	for _, a := range p.acked {
		if now.Sub(a.at) <= rtt+p.draw {
			keep = append(keep, a)
			took += a.bytes
		}
	}
	p.acked = keep
	least, most := rowsFlightLeast, rowsFlightMost
	if p.guest {
		least, most = rowsGuestLeast, rowsGuestMost
	}
	return min(max(least, took*5/4), most)
}

// due says whether a frame may go now, and if not, how long until one may: 0 is when an ack
// or output comes.
func (p *rowPump) due(now time.Time) (bool, time.Duration) {
	if p.first {
		return true, 0
	}
	most := rowsFlightMost
	if p.guest {
		most = rowsGuestMost
	}
	if len(p.flight) >= rowsFlightFrames || p.inFlight >= most {
		// Nothing goes, an echo neither, until an ack comes.
		return false, 0
	}
	if !p.echo.IsZero() {
		if now.Sub(p.echo) < rowsEchoFor {
			return true, 0
		}
		p.echo = time.Time{}
	}
	if len(p.flight) > 0 {
		rtt := p.rttMin
		if rtt == time.Hour {
			rtt = 0
		}
		if now.Sub(p.flight[0].at) > rtt+p.draw+rowsAgeSlack || p.inFlight >= p.limit(now) {
			return false, 0
		}
	}
	if wait := p.draw - now.Sub(p.last); wait > 0 {
		return false, wait
	}
	return true, 0
}

// next is the next msgRows frame for the subscription, or nil and how long to wait for one:
// 0 is until something wakes it.
func (p *rowPump) next(scr framer, now time.Time, force bool) ([]byte, time.Duration) {
	p.making.Lock()
	defer p.making.Unlock()
	return p.nextMaking(scr, now, force)
}

// nextMaking is next, with making held.
func (p *rowPump) nextMaking(scr framer, now time.Time, force bool) ([]byte, time.Duration) {
	p.mu.Lock()
	if len(p.pieces) > 0 {
		f := p.pieces[0]
		p.pieces = p.pieces[1:]
		p.mu.Unlock()
		return f, 0
	}
	if scr == nil || p.ended && !force {
		p.mu.Unlock()
		return nil, 0
	}
	if !force {
		if ok, wait := p.due(now); !ok {
			p.mu.Unlock()
			return nil, wait
		}
	}
	since, epoch, sent, wholeAsked, first, echo := p.sent, p.epoch, p.sent, p.whole, p.first, p.echo
	if wholeAsked {
		since = 0
	}
	digest := now.Sub(p.digestAt) >= rowsDigestEvery
	p.mu.Unlock()
	// The screen is asked with mu let go: a typist's key, or an ack, never waits for a frame
	// being made. making keeps one frame made at a time.
	// A guest's whole frames are counted before one is made: the cap holds off the work
	// as well as the bytes.
	whole := scr.Whole(epoch, since)
	if whole && p.guest && !force {
		p.mu.Lock()
		keep := p.keys[:0]
		for _, k := range p.keys {
			if now.Sub(k) < time.Second {
				keep = append(keep, k)
			}
		}
		p.keys = keep
		if len(p.keys) >= rowsGuestKeys {
			wait := time.Second - now.Sub(p.keys[0])
			p.mu.Unlock()
			return nil, wait
		}
		p.mu.Unlock()
	}
	var f []byte
	var seq uint64
	var err error
	if wholeAsked {
		// Under a number of its own: its ack names it alone.
		f, seq, err = scr.FrameWhole(epoch, sent, digest)
	} else {
		f, seq, err = scr.FrameWith(epoch, since, first || force, digest)
	}
	if err != nil {
		return nil, 0
	}
	if f == nil {
		// Nothing new: perhaps held, by the program or for want of memory, with nothing
		// to come that would wake the subscription.
		return nil, scr.Again()
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if f[1]&8 != 0 {
		p.digestAt = now
	}
	if whole && p.guest && !force {
		p.keys = append(p.keys, now)
	}
	p.epoch, p.sent, p.last, p.first = scr.Epoch(), seq, now, false
	if p.echo.Equal(echo) {
		// A key typed while the frame was made is echoed by the next.
		p.echo = time.Time{}
	}
	if wholeAsked {
		p.whole = false
	}
	p.flight = append(p.flight, flown{seq: seq, bytes: len(f), at: now})
	p.inFlight += len(f)
	for len(f) > 0 {
		n := min(len(f), RowsPiece)
		last := byte(0)
		if n == len(f) {
			last = 1
		}
		p.pieces = append(p.pieces, frame(msgRows, append([]byte{last}, f[:n]...)))
		f = f[n:]
	}
	first0 := p.pieces[0]
	p.pieces = p.pieces[1:]
	return first0, 0
}

// rowsAck reads an ack's body; false for one that is not.
func rowsAck(body []byte) (rowsAckMsg, bool) {
	var m rowsAckMsg
	return m, json.Unmarshal(body, &m) == nil
}

// rowsScreen is the terminal's screen as a framer, or nil.
func (t *term) rowsScreen() framer {
	t.mu.Lock()
	defer t.mu.Unlock()
	f, _ := t.scr.(framer)
	return f
}

// rowsNext is the subscription's next frame, for its writer. mu is not held.
func (s *sub) rowsNext(force bool) (p []byte, wait time.Duration) {
	scr := s.t.rowsScreen()
	defer s.t.contain()
	return s.rows.next(scr, time.Now(), force)
}

// contain is deferred where the screen is asked for frames, pages and finds outside the
// terminal's reader: a screen that panics there ends its own terminal and no other, as one
// that panics with output does (call).
func (t *term) contain() {
	if recover() == nil {
		return
	}
	t.scrMu.Lock()
	t.mu.Lock()
	after := t.fail()
	t.mu.Unlock()
	t.scrMu.Unlock()
	after()
}

// rowsBackend is a backend that sends frames.
type rowsBackend interface {
	subscribeRows(c io.ReadWriter, id string, view, guest bool, epoch, from uint64) (subscription, *Error)
}

// rowsSub is a subscription of frames: it takes acks, and a typist's input arms the echo.
type rowsSub interface {
	subscription
	ack(body []byte) bool
	ask(body []byte) bool
}

type rowsTyping struct{ typing }

func (y rowsTyping) ask(body []byte) bool { return y.s.asker.ask(body) }
func (y rowsTyping) leave() {
	y.s.asker.close()
	y.typing.leave()
}
func (v rowsViewing) ask(body []byte) bool { return v.s.asker.ask(body) }
func (v rowsViewing) leave() {
	v.s.asker.close()
	v.viewing.leave()
}

func (y rowsTyping) typed(p []byte) bool {
	y.s.rows.typed(time.Now())
	return y.typing.typed(p)
}

func (y rowsTyping) ack(body []byte) bool { return ackOn(y.s, body) }

type rowsViewing struct{ viewing }

func (v rowsViewing) ack(body []byte) bool { return ackOn(v.s, body) }

func ackOn(s *sub, body []byte) bool {
	m, ok := rowsAck(body)
	if !ok {
		return false
	}
	if !s.rows.ack(m, time.Now()) {
		return false
	}
	s.poke()
	return true
}

func (s *Server) subscribeRows(c io.ReadWriter, id string, view, guest bool, epoch, from uint64) (subscription, *Error) {
	conn, ok := c.(net.Conn)
	if !ok {
		return nil, errf(CodeInternal, "not a connection")
	}
	t := s.term(id)
	if t == nil {
		return nil, errf(CodeNotFound, "no such terminal")
	}
	if t.rowsScreen() == nil {
		return nil, errf(CodeUnsupported, "the terminal's screen makes no frames")
	}
	// Frames are the owner's alone for now, whatever the engine asks: reading frames of a very
	// large or very colourful screen can use up the terminal library's memory, and a guest
	// must not be able to make the owner's terminal start again empty.
	if guest {
		return nil, errf(CodeRefused, "frames are not sent to a guest")
	}
	sb, e := t.subscribe(conn, view, guest, func(sb *sub) {
		sb.rows = newRowPump(guest, epoch, from)
		sb.asker = newAsker(sb)
		// Owed no snapshot: it is sent frames.
		sb.stale, sb.synced = false, true
	})
	if e != nil {
		return nil, e
	}
	go sb.run()
	if view {
		return rowsViewing{viewing{s: sb}}, nil
	}
	return rowsTyping{typing{t: t, s: sb}}, nil
}

// subscribeAs subscribes as the hello asks: to frames, or to a snapshot and the output after.
func subscribeAs(c io.ReadWriter, b backend, h helloMsg) (subscription, *Error) {
	view := h.Role == roleView
	if h.Rows == 0 {
		return b.subscribe(c, h.ID, view, h.Guest)
	}
	rb, ok := b.(rowsBackend)
	if !ok || h.Rows != RowsVersion {
		return nil, errf(CodeUnsupported, "no frames of version %d", h.Rows)
	}
	return rb.subscribeRows(c, h.ID, view, h.Guest, h.RowsEpoch, h.RowsFrom)
}

// rowsVersions is what the holder's Info says of frames: the versions it makes, none without
// an emulator.
func rowsVersions(emulator bool) uint32 {
	if !emulator {
		return 0
	}
	return 1 << RowsVersion
}

const (
	// The least time between two bells a terminal sends; one rung sooner is dropped.
	bellEvery = 200 * time.Millisecond
	// A bell goes only to a subscriber with less than this waiting for it.
	bellRoom = 4 << 10
)

// rang says whether bells the program rang go to subscribers of frames: some were rung, and
// the last went long enough ago. t.mu is held.
func (t *term) rang(bells int) bool {
	if bells == 0 || time.Since(t.bellAt) < bellEvery {
		return false
	}
	t.bellAt = time.Now()
	return true
}

// ring sends a bell, unless the subscriber has anything much waiting: a bell is never queued.
// t.mu is held.
func (s *sub) ring() {
	if s.gone || s.last || s.queued >= bellRoom {
		return
	}
	f := frame(msgBell, nil)
	s.t.srv.charge(int64(len(f)))
	s.enqueue(f)
}

// lastFrames is the screen as the shell left it, for each subscriber of frames, made before
// the screen goes at the exit: what is still on its way of a frame, then one frame made now.
// mu is held, and let go while the frames are made.
func (t *term) lastFrames() map[*sub][][]byte {
	var subs []*sub
	for s := range t.subs {
		if s.rows != nil && !s.last && !s.stale && !s.gone {
			subs = append(subs, s)
		}
	}
	scr, _ := t.scr.(framer)
	if len(subs) == 0 || scr == nil {
		return nil
	}
	t.mu.Unlock()
	defer t.mu.Lock()
	out := map[*sub][][]byte{}
	now := time.Now()
	for _, s := range subs {
		func() {
			// The terminal is ending: a screen that panics now has no last frame to give.
			defer func() { _ = recover() }()
			out[s] = s.rows.final(scr, now)
		}()
	}
	return out
}

// sendLast queues a subscriber's last frame before its exit. mu is held.
func (t *term) sendLast(s *sub, pieces [][]byte) {
	if s.rows == nil || pieces == nil {
		return
	}
	for _, p := range pieces {
		t.srv.charge(int64(len(p)))
		s.enqueue(p)
	}
}

// final is what is left of the frame being written, then one frame made now, whatever the
// window: one, and no more, since a frame forced on a live screen is made anew at every ask.
func (p *rowPump) final(scr framer, now time.Time) [][]byte {
	p.making.Lock()
	defer p.making.Unlock()
	p.mu.Lock()
	out := p.pieces
	p.pieces, p.ended = nil, true
	p.mu.Unlock()
	f, _ := p.nextMaking(scr, now, true)
	if f == nil {
		return out
	}
	out = append(out, f)
	p.mu.Lock()
	out = append(out, p.pieces...)
	p.pieces = nil
	p.mu.Unlock()
	return out
}

// answers is what of s's queue is answers of history and find, which are sent whole or not
// begun: one whose first pieces are on their way is never cut. They are bounded apart
// (historyHeld).
func (s *sub) answers() (q [][]byte, bytes int64) {
	if s.rows == nil {
		return nil, 0
	}
	for _, f := range s.q {
		if len(f) > 0 && f[0] == msgRowsAnswer {
			q = append(q, f)
			bytes += int64(len(f))
		}
	}
	return q, bytes
}

// droppable is what of s's queue falling behind would free.
func (s *sub) droppable() int64 {
	_, kept := s.answers()
	return s.queued - kept
}
