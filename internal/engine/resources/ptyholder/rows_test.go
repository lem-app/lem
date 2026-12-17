// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// rowsReader reads a subscription of frames into a view, acking each frame it applies.
type rowsReader struct {
	mu     sync.Mutex
	v      screen.View
	frames int
	exited bool
	err    error
	ack    bool
}

func readRows(t *testing.T, v *View, ack bool) *rowsReader {
	r := &rowsReader{ack: ack}
	go func() {
		var buf, prev []byte
		for {
			ev, err := v.Next()
			if err != nil {
				r.mu.Lock()
				r.err = err
				r.mu.Unlock()
				return
			}
			switch ev.Kind {
			case EventRows:
				buf = append(buf, ev.Data...)
				if !ev.Last {
					continue
				}
				r.mu.Lock()
				err := r.v.Apply(buf)
				seq := r.v.Seq
				r.frames++
				r.mu.Unlock()
				if err != nil {
					t.Errorf("a frame from the holder refused: %v\nframe %q\nbefore %q", err, buf, prev)
					return
				}
				prev = append(prev[:0], buf...)
				buf = buf[:0]
				if ack {
					_ = v.Ack(seq, 16*time.Millisecond, false)
				}
			case EventExit:
				r.mu.Lock()
				r.exited = true
				r.mu.Unlock()
				return
			case EventSnapshot, EventOutput, EventSnapshotPiece:
				t.Errorf("a subscription of frames was sent event %d", ev.Kind)
				return
			}
		}
	}()
	return r
}

func (r *rowsReader) text() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	var b strings.Builder
	for _, l := range r.v.Lines {
		for _, c := range l.Cells(r.v.Cols) {
			b.WriteString(c.Text)
		}
		b.WriteByte('\n')
	}
	return b.String()
}

func (r *rowsReader) state() (frames int, exited bool, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.frames, r.exited, r.err
}

// A subscription that asks for frames is sent frames and nothing of the output: the owner's
// typist, which acks them, and a guest's viewer, which acks them too. A key's echo comes in a
// frame of its own at once, and the screen as the shell left it before the exit.
func TestRowsSubscriptions(t *testing.T) {
	h := realHolder(t, nil)
	info, err := h.c.Hello(ctx(t))
	if err != nil || info.Rows&(1<<RowsVersion) == 0 {
		t.Fatalf("the holder does not say it sends frames: %+v %v", info, err)
	}
	id := termID()
	h.create(id)
	ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	owner := readRows(t, &ty.View, true)
	gv, err := h.c.ViewRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer gv.Close()
	guest := readRows(t, gv, true)
	if err := ty.Input([]byte("echo rows$((6*7))\r")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the owner's frames to show the output", func() bool { return strings.Contains(owner.text(), "rows42") })
	waitFor(t, "the view's frames to show the output", func() bool { return strings.Contains(guest.text(), "rows42") })
	// A key typed at rest: its echo is in a frame within moments.
	before, _, _ := owner.state()
	at := time.Now()
	if err := ty.Input([]byte("Q")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the echo", func() bool { n, _, _ := owner.state(); return n > before && strings.Contains(owner.text(), "Q") })
	if d := time.Since(at); d > 500*time.Millisecond {
		t.Errorf("the echo came after %v", d)
	}
	if err := ty.Input([]byte("\x15exit\r")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the exit", func() bool { _, ex, _ := owner.state(); return ex })
	if !strings.Contains(owner.text(), "exit") {
		t.Errorf("the last frame before the exit does not show the exit typed:\n%s", owner.text())
	}
}

// The planted attack: a guest's subscription to frames, typing or viewing, asked of the holder
// directly. The control: the holder refuses it whatever the engine allows, and the terminal
// is there for the owner all the same.
func TestRowsAreRefusedToAGuest(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	// The holder answers the subscription's first read with the refusal.
	first := func(v *View, err error) error {
		if err != nil {
			return err
		}
		defer v.Close()
		_ = v.SetReadDeadline(time.Now().Add(10 * time.Second))
		ev, err := v.Next()
		if err == nil {
			return fmt.Errorf("sent event %d", ev.Kind)
		}
		return err
	}
	gt, err := h.c.TypeRows(ctx(t), id, true, 0, 0)
	var gtv *View
	if gt != nil {
		gtv = &gt.View
	}
	if err := first(gtv, err); CodeOf(err) != CodeRefused {
		t.Errorf("a guest's typing subscription to frames: %v", err)
	}
	if err := first(h.c.ViewRows(ctx(t), id, true, 0, 0)); CodeOf(err) != CodeRefused {
		t.Errorf("a guest's view of frames: %v", err)
	}
	ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	r := readRows(t, &ty.View, true)
	waitFor(t, "the owner's first frame", func() bool { n, _, _ := r.state(); return n > 0 })
}

// The planted attack: a viewer that sends acks of frames it was never sent, again and again.
// The control: the holder ends that subscription, and takes no other message from a viewer.
func TestRowsBogusAcksEndTheSubscription(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	v, err := h.c.ViewRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	r := readRows(t, v, false)
	waitFor(t, "a first frame", func() bool { n, _, _ := r.state(); return n > 0 })
	for i := 0; i < rowsBadAcks+10; i++ {
		if v.Ack(1<<30+uint64(i), 0, false) != nil {
			break
		}
	}
	waitFor(t, "the subscription to end", func() bool { _, _, err := r.state(); return err != nil })
	_, _, err = r.state()
	if !errors.Is(err, ErrUnreachable) && CodeOf(err) != CodeInvalid {
		t.Errorf("ended with %v", err)
	}
	// And a view's other messages are still refused.
	v2, err := h.c.ViewRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer v2.Close()
	r2 := readRows(t, v2, true)
	if _, err := v2.conn.Write(jsonFrame(msgInput, nil)); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the viewer that typed to be ended", func() bool { _, _, err := r2.state(); return err != nil })
}

// A frame's window: a subscriber that never acks is sent no more than the bound allows, and
// the holder holds nothing for it beyond the frame being written.
func TestRowsWithoutAcksStopAtTheBound(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	r := readRows(t, &ty.View, false)
	if err := ty.Input([]byte("i=0; while [ $i -lt 20000 ]; do echo line $i of a flood; i=$((i+1)); done\r")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(3 * time.Second)
	n, _, _ := r.state()
	// No acks: the first frames fill the least bound, and the age bound stops the rest.
	if n > 40 {
		t.Errorf("a typist that acks nothing was sent %d frames in 3 s", n)
	}
	if n == 0 {
		t.Errorf("no frame at all")
	}
}

// The tests' counted screen makes frames as the emulator's does.
func (c *counted) FrameWith(epoch, since uint64, fresh, digest bool) ([]byte, uint64, error) {
	if c.panics.Load() {
		panic("planted in the frames")
	}
	return c.Screen.(framer).FrameWith(epoch, since, fresh, digest)
}

func (c *counted) FrameWhole(epoch, have uint64, digest bool) ([]byte, uint64, error) {
	return c.Screen.(framer).FrameWhole(epoch, have, digest)
}

func (c *counted) Again() time.Duration { return c.Screen.(framer).Again() }

func (c *counted) Whole(epoch, since uint64) bool { return c.Screen.(framer).Whole(epoch, since) }
func (c *counted) Epoch() uint64                  { return c.Screen.(framer).Epoch() }

// fakeFramer makes a frame of the given size on every ask, and counts them.
type fakeFramer struct {
	seq   uint64
	size  int
	whole bool
	made  int
}

func (f *fakeFramer) FrameWith(epoch, since uint64, fresh, digest bool) ([]byte, uint64, error) {
	f.seq++
	f.made++
	return make([]byte, f.size), f.seq, nil
}
func (f *fakeFramer) FrameWhole(epoch, have uint64, digest bool) ([]byte, uint64, error) {
	return f.FrameWith(epoch, 0, true, digest)
}
func (f *fakeFramer) Again() time.Duration           { return 0 }
func (f *fakeFramer) Whole(epoch, since uint64) bool { return f.whole }
func (f *fakeFramer) Epoch() uint64                  { return 7 }

// drainPump takes every piece of the frame being written.
func drainPump(p *rowPump, scr framer, now time.Time) (sent bool) {
	f, _ := p.next(scr, now, false)
	for f != nil {
		sent = true
		if len(p.pieces) == 0 {
			break
		}
		f, _ = p.next(scr, now, false)
	}
	return sent
}

// The planted attack: acks of frames not yet sent, which would empty what is in flight and let
// more go than the link took. The control: such an ack is counted and changes nothing.
func TestRowsAckOfAFrameNotSent(t *testing.T) {
	scr := &fakeFramer{size: 1000}
	p := newRowPump(false, 0, 0)
	now := time.Now()
	for range 3 {
		drainPump(p, scr, now)
		now = now.Add(time.Second)
	}
	flying := len(p.flight)
	if p.ack(rowsAckMsg{Seq: p.sent + 5}, now); len(p.flight) != flying || p.bad != 1 {
		t.Fatalf("an ack of a frame not sent took %d frames off the flight, bad %d", flying-len(p.flight), p.bad)
	}
	if !p.ack(rowsAckMsg{Seq: p.sent}, now) || len(p.flight) != 0 {
		t.Fatal("an ack of the last frame sent did not empty the flight")
	}
}

// The planted attack: a guest that types and never acks, each key's echo past the bounds.
// The control: what is in flight stops at rowsFlightFrames, echo or not.
func TestRowsEchoesWithoutAcksAreBounded(t *testing.T) {
	scr := &fakeFramer{size: 100}
	p := newRowPump(true, 0, 0)
	now := time.Now()
	for range 10 * rowsFlightFrames {
		p.typed(now)
		drainPump(p, scr, now)
		now = now.Add(time.Millisecond)
	}
	if len(p.flight) > rowsFlightFrames {
		t.Fatalf("%d frames in flight", len(p.flight))
	}
}

// A guest's whole frames are capped before one is made: a guest far behind costs the screen
// no more than the cap's worth of work.
func TestRowsGuestWholeFramesAreNotMadePastTheCap(t *testing.T) {
	scr := &fakeFramer{size: 100, whole: true}
	p := newRowPump(true, 0, 0)
	now := time.Now()
	for i := range 100 {
		drainPump(p, scr, now)
		if ack := p.sent; ack > 0 && len(p.flight) > 0 {
			p.ack(rowsAckMsg{Seq: ack}, now)
		}
		now = now.Add(5 * time.Millisecond)
		_ = i
	}
	// Half a second: the first frame, and the cap of two whole frames a second.
	if scr.made > 1+rowsGuestKeys {
		t.Fatalf("%d whole frames made in half a second", scr.made)
	}
}

// A subscriber that resumes at the frame it holds, on a screen where nothing has changed since,
// is sent a frame all the same: one that changes nothing, building on the one it holds.
func TestRowsResumeOnAnIdleScreen(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	v, err := h.c.ViewRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	r := readRows(t, v, true)
	waitFor(t, "a first frame", func() bool { n, _, _ := r.state(); return n > 0 })
	time.Sleep(300 * time.Millisecond)
	r.mu.Lock()
	epoch, seq := r.v.Epoch, r.v.Seq
	held := r.v
	r.mu.Unlock()
	v.Close()
	v2, err := h.c.ViewRows(ctx(t), id, false, epoch, seq)
	if err != nil {
		t.Fatal(err)
	}
	defer v2.Close()
	_ = v2.SetReadDeadline(time.Now().Add(5 * time.Second))
	var buf []byte
	for {
		ev, err := v2.Next()
		if err != nil {
			t.Fatalf("no frame on resuming at %d: %v", seq, err)
		}
		if ev.Kind != EventRows {
			continue
		}
		buf = append(buf, ev.Data...)
		if ev.Last {
			break
		}
	}
	if err := held.Apply(buf); err != nil {
		t.Fatalf("the first frame on resuming does not build on the one held: %v", err)
	}
}

// Other messages may come between the pieces of a frame: the reader gives them in order, and
// the frame's pieces still make the frame.
func TestRowsPiecesWithOtherMessagesBetween(t *testing.T) {
	var b bytes.Buffer
	b.Write(frame(msgRows, []byte{0, 'a', 'b'}))
	b.Write(jsonFrame(msgTaken, takenMsg{Bytes: 1}))
	b.Write(jsonFrame(msgSize, sizeMsg{Cols: 80, Rows: 24}))
	b.Write(frame(msgRows, []byte{1, 'c'}))
	w := newWindow()
	if err := w.take(1); err != nil {
		t.Fatal(err)
	}
	v := &View{r: &b, win: w}
	var kinds []EventKind
	var data []byte
	for range 3 {
		ev, err := v.Next()
		if err != nil {
			t.Fatal(err)
		}
		kinds = append(kinds, ev.Kind)
		data = append(data, ev.Data...)
	}
	if !slices.Equal(kinds, []EventKind{EventRows, EventSize, EventRows}) || string(data) != "abc" {
		t.Fatalf("%v %q", kinds, data)
	}
}

// And it answers history and find as the emulator's does.
func (c *counted) Page(a screen.Ask) (screen.Answer, error) {
	if c.pagePanics.Load() {
		panic("planted in a page")
	}
	return c.Screen.(historyScreen).Page(a)
}
func (c *counted) NewFind(needle string) *screen.Find {
	return c.Screen.(historyScreen).NewFind(needle)
}
