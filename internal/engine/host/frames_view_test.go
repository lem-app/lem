// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol/wire"
)

type bufferedStream struct{ n atomic.Uint64 }

func (b *bufferedStream) BufferedAmount() uint64 { return b.n.Load() }

type viewStream struct {
	done    chan struct{}
	written atomic.Int32
}

func (v *viewStream) Write(p []byte) (int, error) { return len(p), nil }
func (v *viewStream) Close() error                { return nil }
func (v *viewStream) Resize(cols, rows uint16)    {}
func (v *viewStream) Done() <-chan struct{}       { return v.done }
func (v *viewStream) Exit() []byte                { return nil }
func (v *viewStream) CarriesFrames() bool         { return true }
func (v *viewStream) ViewFrameWritten()           { v.written.Add(1) }

// The planted attack: a view on a link that takes nothing, its stream's writes piling up. The
// control: its frame is acked only once what the stream has not sent is under the bound, so
// the holder sends it no more.
func TestAViewsFrameIsAckedWhenItsLinkTookIt(t *testing.T) {
	b := &bufferedStream{}
	b.n.Store(1 << 20)
	v := &viewStream{done: make(chan struct{})}
	piece := append([]byte{wire.TagFrames, 1}, "frame"...)
	acked := make(chan struct{})
	go func() {
		viewFrameWritten(b, v, piece)
		close(acked)
	}()
	select {
	case <-acked:
		t.Fatal("a view's frame was acked while its link held a MiB unsent")
	case <-time.After(100 * time.Millisecond):
	}
	b.n.Store(0)
	<-acked
	if v.written.Load() != 1 {
		t.Fatalf("acked %d times", v.written.Load())
	}
}
