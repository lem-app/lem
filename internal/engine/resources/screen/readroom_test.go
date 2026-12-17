// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
)

// refuseRenders has the library refused memory at the next n reads of a render state.
func refuseRenders(p *Pool, n int64) {
	var left atomic.Int64
	left.Store(n)
	p.planted = func(at string, t *term) {
		if at == "render" && left.Add(-1) >= 0 {
			t.m.mem.denied = true
		}
	}
}

// The planted attack: the library refused memory for a reader's render state, as near the
// machine's limit. The control: a frame, a page or a find refused waits and is read again,
// and the terminal is never begun again for it; what is read then is the screen.
func TestAReaderRefusedMemoryEndsNothing(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(40, 10)
	for i := range 300 {
		s.Write(fmt.Appendf(nil, "row %d\r\n", i))
	}
	var v View
	take := func() bool {
		f, _, err := s.Frame(v.Epoch, v.Seq)
		if err != nil {
			t.Fatal(err)
		}
		if f == nil {
			return false
		}
		if err := v.Apply(f); err != nil {
			t.Fatal(err)
		}
		return true
	}
	take()
	s.Write([]byte("refused\r\n"))
	refuseRenders(p, 1)
	if take() {
		t.Fatal("a frame of a read refused memory")
	}
	if s.Faults() != 0 {
		t.Fatalf("a frame refused memory began the terminal again: %v", s.Fault())
	}
	// Its reader is told when to ask again, with no output to wake it.
	if d := s.Again(); d <= 0 || d > refusedAgain {
		t.Fatalf("a read refused memory is to be made again in %v", d)
	}
	s.Write([]byte("after\r\n"))
	take()
	if d := differs(t, s, &v); d != "" {
		t.Fatalf("after a refused read: %s", d)
	}
	refuseRenders(p, 1)
	a := page(t, s, Ask{Kind: AskPage, From: 100, Count: 20})
	if a.Status != HistoryBusy || s.Faults() != 0 {
		t.Fatalf("a page refused memory: status %d, faults %d", a.Status, s.Faults())
	}
	a = page(t, s, Ask{Kind: AskPage, From: 100, Count: 20})
	if a.Status != HistoryOK || len(a.Lines) != 20 || strings.TrimRight(lineString(a.Lines[0].Cells(a.Cols)), " ") != "row 100" {
		t.Fatalf("the page asked again: status %d, %d lines, first %q", a.Status, len(a.Lines), lineString(a.Lines[0].Cells(a.Cols)))
	}
	refuseRenders(p, 3)
	if hits, _, _ := findAll(t, s, "row 2"); len(hits) != 111 || s.Faults() != 0 {
		t.Fatalf("a find refused memory now and then: %d hits, faults %d", len(hits), s.Faults())
	}
}
