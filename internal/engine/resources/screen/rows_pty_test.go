// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/creack/pty"
)

// The child of TestRowsPTYFlood: "y" and a newline, one write each, for ever.
func init() {
	if os.Getenv("LEM_ROWS_YES") == "1" {
		line := []byte("y\n")
		for {
			if _, err := os.Stdout.Write(line); err != nil {
				os.Exit(0)
			}
		}
	}
}

// TestRowsPTYFlood measures a program that prints through a PTY into a
// screen, read as a holder reads it, while readers take 60 frames a second:
// a line a write (this test's own child), and GNU yes, which writes 8 KiB at
// a time.
func TestRowsPTYFlood(t *testing.T) {
	if !*rowsBench {
		t.Skip("measures; -args -rows.bench runs it")
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	b.WriteString("\n| program | readers | run | output MB/s | reads/s | bytes a read | frames/s each | frame p50 | frame p99 |\n|---|---|---|---|---|---|---|---|---|\n")
	progs := []struct {
		name string
		cmd  func() *exec.Cmd
	}{
		{"a line a write", func() *exec.Cmd {
			c := exec.Command(self)
			c.Env = append(os.Environ(), "LEM_ROWS_YES=1")
			return c
		}},
		{"yes", func() *exec.Cmd { return exec.Command("yes") }},
	}
	for _, pr := range progs {
		// -1 readers: the PTY read and the bytes dropped, no screen.
		for _, readers := range []int{-1, 0, 1, 8} {
			for run := 1; run <= 3; run++ {
				mbs, rps, per, fps, p50, p99 := ptyFlood(t, pr.cmd(), readers)
				who := fmt.Sprint(readers)
				if readers < 0 {
					who = "no screen"
				}
				fmt.Fprintf(&b, "| %s | %s | %d | %.1f | %.0f | %.0f | %.1f | %.0f µs | %.0f µs |\n", pr.name, who, run, mbs, rps, per, fps, p50, p99)
			}
		}
	}
	t.Log(b.String())
}

func ptyFlood(t *testing.T, cmd *exec.Cmd, readers int) (mbs, rps, per, fps, p50, p99 float64) {
	p := NewPool(Limits{})
	defer p.Close()
	s, err := p.New(benchCols, benchRows)
	if err != nil {
		t.Fatal(err)
	}
	f, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: benchCols, Rows: benchRows})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		cmd.Process.Kill()
		f.Close()
		cmd.Wait()
	}()
	var stop atomic.Bool
	var wg sync.WaitGroup
	var mu sync.Mutex
	var lat []time.Duration
	var frames atomic.Int64
	for r := 0; r < readers; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var seq uint64
			tick := time.NewTicker(time.Second / 60)
			defer tick.Stop()
			var mine []time.Duration
			for !stop.Load() {
				<-tick.C
				t0 := time.Now()
				fr, n, err := s.Frame(s.Epoch(), seq)
				d := time.Since(t0)
				if err != nil {
					return
				}
				if fr != nil {
					seq = n
					frames.Add(1)
					mine = append(mine, d)
				}
			}
			mu.Lock()
			lat = append(lat, mine...)
			mu.Unlock()
		}()
	}
	buf := make([]byte, 64<<10)
	total, reads := 0, 0
	t0 := time.Now()
	for time.Since(t0) < 3*time.Second {
		n, err := f.Read(buf)
		if err != nil {
			break
		}
		if readers >= 0 {
			s.Write(buf[:n])
		}
		total += n
		reads++
	}
	el := time.Since(t0).Seconds()
	stop.Store(true)
	wg.Wait()
	slices.Sort(lat)
	q := func(x float64) float64 {
		if len(lat) == 0 {
			return 0
		}
		return float64(lat[min(int(x*float64(len(lat))), len(lat)-1)].Microseconds())
	}
	if readers > 0 {
		fps = float64(frames.Load()) / el / float64(readers)
	}
	return float64(total) / el / 1e6, float64(reads) / el, float64(total) / float64(max(reads, 1)), fps, q(0.5), q(0.99)
}
