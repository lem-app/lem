// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"testing"
	"time"
)

// TestRowsScrollCost measures a frame of a one-line scroll in a scroll
// region (vim with a status line), at the foot of a plain shell, and of a
// typed key: what of it holds the screen's lock, and all of it.
func TestRowsScrollCost(t *testing.T) {
	if !*rowsBench {
		t.Skip()
	}
	rng := rand.New(rand.NewPCG(1, 1))
	shell := func() ([]byte, []int) {
		var out []byte
		var places []int
		for i := 0; i < benchRows+300; i++ {
			out = append(out, fmt.Sprintf("line %d of plain output from a command\r\n", i)...)
			if i >= benchRows {
				places = append(places, len(out))
			}
		}
		return out, places
	}
	vim := func() ([]byte, []int) {
		var out []byte
		var places []int
		out = append(out, "\x1b[?1049h\x1b[H"...)
		for i := 0; i < benchRows-1; i++ {
			out = append(out, codeLine(rng, i)+"\r\n"...)
		}
		out = append(out, "\x1b[7m-- INSERT --\x1b[m"...)
		places = append(places, len(out))
		for i := benchRows; i < benchRows+300; i++ {
			out = append(out, fmt.Sprintf("\x1b[1;%dr\x1b[%d;1H\n%s\x1b[r\x1b[%d;1H", benchRows-1, benchRows-1, codeLine(rng, i), benchRows/2)...)
			places = append(places, len(out))
		}
		return out, places
	}
	key := func() ([]byte, []int) {
		out := []byte("$ ")
		var places []int
		for i := 0; i < 300; i++ {
			out = append(out, byte('a'+i%26))
			places = append(places, len(out))
		}
		return out, places
	}
	for _, w := range []struct {
		name string
		f    func() ([]byte, []int)
	}{{"vim scroll", vim}, {"shell scroll", shell}, {"key", key}} {
		for rep := 0; rep < 3; rep++ {
			out, places := w.f()
			p := NewPool(Limits{})
			s, _ := p.New(benchCols, benchRows)
			var v View
			var lock, all []time.Duration
			bytes := 0
			fed := 0
			for _, at := range places {
				s.Write(out[fed:at])
				fed = at
				t0 := time.Now()
				s.readFor(false)
				t1 := time.Now()
				f, _, _ := s.Frame(v.Epoch, v.Seq)
				t2 := time.Now()
				lock = append(lock, t1.Sub(t0))
				all = append(all, t2.Sub(t0))
				if f != nil {
					v.Apply(f)
					bytes += len(f)
				}
			}
			p.Close()

			slices.Sort(lock)
			slices.Sort(all)
			t.Logf("%s: under lock p50 %v, all p50 %v p99 %v, %d B/frame", w.name, lock[len(lock)/2], all[len(all)/2], all[len(all)*99/100], bytes/len(places))
		}
	}
}
