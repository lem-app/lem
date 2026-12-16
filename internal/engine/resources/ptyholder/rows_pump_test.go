// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"testing"
	"time"
)

// slowFramer makes its frames only once let go.
type slowFramer struct {
	fakeFramer
	making chan struct{}
	go_    chan struct{}
}

func (f *slowFramer) FrameWith(epoch, since uint64, fresh, digest bool) ([]byte, uint64, error) {
	f.making <- struct{}{}
	<-f.go_
	return f.fakeFramer.FrameWith(epoch, since, fresh, digest)
}

// The planted attack: a frame takes long to make, the screen busy. The control: a typist's key
// and an ack go through meanwhile; typing never waits for drawing.
func TestKeysDoNotWaitForAFrame(t *testing.T) {
	f := &slowFramer{fakeFramer: fakeFramer{size: 100}, making: make(chan struct{}), go_: make(chan struct{})}
	p := newRowPump(false, 7, 0)
	now := time.Now()
	drainPump(p, &f.fakeFramer, now)
	done := make(chan struct{})
	go func() {
		p.next(f, now, true)
		close(done)
	}()
	<-f.making
	took := make(chan time.Duration)
	go func() {
		t0 := time.Now()
		p.typed(time.Now())
		p.ack(rowsAckMsg{Seq: 1, Draw: 16}, time.Now())
		took <- time.Since(t0)
	}()
	select {
	case d := <-took:
		t.Logf("a key and an ack while a frame is made: %v", d)
	case <-time.After(2 * time.Second):
		t.Error("a key waited for a frame being made")
	}
	close(f.go_)
	<-done
}

// digestFramer marks a frame as carrying the digest when it is asked for one, and counts them.
type digestFramer struct {
	fakeFramer
	digests int
}

func (f *digestFramer) FrameWith(epoch, since uint64, fresh, digest bool) ([]byte, uint64, error) {
	b, seq, err := f.fakeFramer.FrameWith(epoch, since, fresh, digest)
	if digest {
		b[1] |= 8
		f.digests++
	}
	return b, seq, err
}

// A digest is asked for once a second, whatever the frames: each costs the screen a read of
// every row.
func TestADigestOnceASecond(t *testing.T) {
	f := &digestFramer{fakeFramer: fakeFramer{size: 100}}
	p := newRowPump(false, 7, 0)
	now := time.Now()
	for i := range 120 {
		at := now.Add(time.Duration(i) * 25 * time.Millisecond)
		if drainPump(p, f, at) {
			p.ack(rowsAckMsg{Seq: f.seq, Draw: 16}, at)
		}
	}
	if f.digests != 3 {
		t.Errorf("%d digests over 3 s of frames", f.digests)
	}
}

// A frame on its way for longer than the browser takes to draw and answer is waited for: no
// more go until its ack comes, however few are on their way.
func TestAFrameTooLongOnItsWayStopsTheRest(t *testing.T) {
	f := &fakeFramer{size: 100}
	p := newRowPump(false, 7, 0)
	now := time.Now()
	drainPump(p, f, now)
	p.ack(rowsAckMsg{Seq: f.seq, Draw: 16}, now.Add(10*time.Millisecond))
	drainPump(p, f, now.Add(50*time.Millisecond))
	if ok, _ := p.due(now.Add(70 * time.Millisecond)); !ok {
		t.Fatal("a frame young on its way held the next")
	}
	if ok, _ := p.due(now.Add(2 * time.Second)); ok {
		t.Fatal("a frame two seconds on its way did not hold the next")
	}
}
