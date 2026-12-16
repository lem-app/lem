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
