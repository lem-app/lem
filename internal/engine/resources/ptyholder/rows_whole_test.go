// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// The planted attack: a reader asks for a whole frame while the screen is idle. The control:
// the whole frame has a number of its own, its ack is good, and the frames go on.
func TestAWholeFrameOnAnIdleScreen(t *testing.T) {
	h := realHolder(t, nil)
	id := termID()
	h.create(id)
	ty, err := h.c.TypeRows(ctx(t), id, false, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	var v screen.View
	var buf []byte
	next := func() (key bool) {
		t.Helper()
		_ = ty.SetReadDeadline(time.Now().Add(10 * time.Second))
		for {
			ev, err := ty.Next()
			if err != nil {
				t.Fatalf("at frame %d: %v", v.Seq, err)
			}
			if ev.Kind != EventRows {
				continue
			}
			buf = append(buf, ev.Data...)
			if !ev.Last {
				continue
			}
			key = buf[1]&1 != 0
			if err := v.Apply(buf); err != nil {
				t.Fatal(err)
			}
			buf = nil
			return key
		}
	}
	shows := func(s string) bool {
		for _, l := range v.Lines {
			if strings.Contains(lineText(l, v.Cols), s) {
				return true
			}
		}
		return false
	}
	_ = ty.Input([]byte("read x; echo after$((6*7))\r"))
	for next(); !shows("read x"); next() {
		_ = ty.Ack(v.Seq, 16*time.Millisecond, false)
	}
	// The screen is idle, the shell waiting for a line: a whole frame is asked for with the
	// ack of the last frame.
	time.Sleep(100 * time.Millisecond)
	was := v.Seq
	_ = ty.Ack(v.Seq, 16*time.Millisecond, true)
	for !next() {
		_ = ty.Ack(v.Seq, 16*time.Millisecond, false)
	}
	if v.Seq <= was {
		t.Fatalf("the whole frame came as %d, after %d", v.Seq, was)
	}
	_ = ty.Ack(v.Seq, 16*time.Millisecond, false)
	_ = ty.Input([]byte("go\r"))
	for !shows("after42") {
		next()
		_ = ty.Ack(v.Seq, 16*time.Millisecond, false)
	}
}
