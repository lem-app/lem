// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"errors"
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
					_ = v.Ack(seq, 16*time.Millisecond)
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
	if err != nil || !info.Rows {
		t.Fatalf("the holder does not say it sends frames: %+v %v", info, err)
	}
	id := termID()
	h.create(id)
	ty, err := h.c.TypeRows(ctx(t), id, false, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	owner := readRows(t, &ty.View, true)
	gv, err := h.c.ViewRows(ctx(t), id, true, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer gv.Close()
	guest := readRows(t, gv, true)
	if err := ty.Input([]byte("echo rows$((6*7))\r")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the owner's frames to show the output", func() bool { return strings.Contains(owner.text(), "rows42") })
	waitFor(t, "the guest's frames to show the output", func() bool { return strings.Contains(guest.text(), "rows42") })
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

// The planted attack: a viewer that sends acks of frames it was never sent, again and again.
// The control: the holder ends that subscription, and takes no other message from a viewer.
func TestRowsBogusAcksEndTheSubscription(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	v, err := h.c.ViewRows(ctx(t), id, true, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	r := readRows(t, v, false)
	waitFor(t, "a first frame", func() bool { n, _, _ := r.state(); return n > 0 })
	for i := 0; i < rowsBadAcks+10; i++ {
		if v.Ack(1<<30+uint64(i), 0) != nil {
			break
		}
	}
	waitFor(t, "the subscription to end", func() bool { _, _, err := r.state(); return err != nil })
	_, _, err = r.state()
	if !errors.Is(err, ErrUnreachable) && CodeOf(err) != CodeInvalid {
		t.Errorf("ended with %v", err)
	}
	// And a view's other messages are still refused.
	v2, err := h.c.ViewRows(ctx(t), id, true, 0)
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
	ty, err := h.c.TypeRows(ctx(t), id, true, 0)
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
	// A guest with no acks: the first frames fill the least bound, and the age bound stops the
	// rest.
	if n > 40 {
		t.Errorf("a guest that acks nothing was sent %d frames in 3 s", n)
	}
	if n == 0 {
		t.Errorf("no frame at all")
	}
}

// The tests' counted screen makes frames as the emulator's does.
func (c *counted) Frame(since uint64) ([]byte, uint64, error) {
	if f, ok := c.Screen.(framer); ok {
		return f.Frame(since)
	}
	return nil, 0, nil
}
