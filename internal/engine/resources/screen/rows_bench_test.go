// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"compress/flate"
	"flag"
	"fmt"
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var rowsBench = flag.Bool("rows.bench", false, "measure the row stream (TestRowsBench)")

// deflater is a stream of frames through one compressor, as a WebSocket
// connection's deflate with its context kept would send them.
type deflater struct {
	buf bytes.Buffer
	w   *flate.Writer
}

func newDeflater() *deflater {
	d := &deflater{}
	d.w, _ = flate.NewWriter(&d.buf, flate.BestSpeed)
	return d
}

// add is the bytes the frame takes on the wire after the frames before it.
func (d *deflater) add(b []byte) int {
	d.buf.Reset()
	d.w.Write(b)
	d.w.Flush()
	return max(d.buf.Len()-4, 0) // the empty block's marker is left off, as permessage-deflate does
}

type kindStats struct {
	frames            int
	enc               []time.Duration
	raw, zip          int
	streamRaw, stream int // the byte stream over the same output
}

func (k *kindStats) row(name string) string {
	slices.Sort(k.enc)
	p := func(q float64) time.Duration { return k.enc[min(int(q*float64(len(k.enc))), len(k.enc)-1)] }
	return fmt.Sprintf("| %-22s | %6d | %8.1f µs | %8.1f µs | %9.0f | %9.0f | %10.0f | %10.0f |", name, k.frames,
		float64(p(0.5).Nanoseconds())/1e3, float64(p(0.99).Nanoseconds())/1e3,
		float64(k.raw)/float64(k.frames), float64(k.zip)/float64(k.frames),
		float64(k.streamRaw)/float64(k.frames), float64(k.stream)/float64(k.frames))
}

// framesOf feeds out to a terminal and takes a frame for one reader at each
// place; the byte stream is measured over the same output.
func framesOf(t *testing.T, cols, rows int, out []byte, places []int, k *kindStats) {
	p := NewPool(Limits{})
	defer p.Close()
	s, err := p.New(uint16(cols), uint16(rows))
	if err != nil {
		t.Fatal(err)
	}
	fz, bz := newDeflater(), newDeflater()
	var v View
	fed := 0
	for _, at := range places {
		s.Write(out[fed:at])
		k.streamRaw += at - fed
		k.stream += bz.add(out[fed:at])
		fed = at
		t0 := time.Now()
		f, _, err := s.Frame(v.Epoch, v.Seq)
		d := time.Since(t0)
		if err != nil {
			t.Fatal(err)
		}
		if f == nil {
			continue
		}
		if err := v.Apply(f); err != nil {
			t.Fatal(err)
		}
		k.frames++
		k.enc = append(k.enc, d)
		k.raw += len(f)
		k.zip += fz.add(f)
	}
}

// Output for the kinds of frame, at 167x46.
const benchCols, benchRows = 167, 46

func codeLine(rng *rand.Rand, n int) string {
	words := []string{"\x1b[38;5;81mfunc\x1b[m", "\x1b[38;5;214mreturn\x1b[m", "x", "y :=", "\x1b[32m\"text\"\x1b[m", "err", "if", "{", "}", "\x1b[2;37m// a comment\x1b[m", "s.frames", "nil"}
	var b strings.Builder
	fmt.Fprintf(&b, "\x1b[33m%5d\x1b[m ", n)
	w := 6
	for w < benchCols-20 {
		word := words[rng.IntN(len(words))]
		b.WriteString(word + " ")
		w += 8
	}
	return b.String()
}

func floodOutput(rng *rand.Rand, n int) []byte {
	var b bytes.Buffer
	for i := 0; b.Len() < n; i++ {
		fmt.Fprintf(&b, "\x1b[3%dm%08d\x1b[m %s\r\n", i%8, i, strings.Repeat(string(rune('a'+rng.IntN(26))), 20+rng.IntN(130)))
	}
	return b.Bytes()
}

func TestRowsBench(t *testing.T) {
	if !*rowsBench {
		t.Skip("measures; -args -rows.bench runs it")
	}
	load, _ := os.ReadFile("/proc/loadavg")
	t.Logf("load average at the start: %s", strings.TrimSpace(string(load)))
	runs := 3
	results := map[string][]*kindStats{}
	var order []string
	add := func(name string, k *kindStats) {
		if _, ok := results[name]; !ok {
			order = append(order, name)
		}
		results[name] = append(results[name], k)
	}
	corpus := loadCorpus(t)
	for run := 0; run < runs; run++ {
		rng := rand.New(rand.NewPCG(uint64(run), 1))
		// A typed key, echoed: one cell and the cursor change.
		{
			k := &kindStats{}
			var out []byte
			var places []int
			out = append(out, "$ "...)
			places = append(places, len(out))
			for i := 0; i < 400; i++ {
				out = append(out, byte('a'+i%26))
				if i%150 == 149 {
					out = append(out, "\r\n$ "...)
				}
				places = append(places, len(out))
			}
			framesOf(t, benchCols, benchRows, out, places, k)
			add("one key", k)
		}
		// Idle: a frame asked for and nothing changed.
		{
			p := NewPool(Limits{})
			s, _ := p.New(benchCols, benchRows)
			s.Write([]byte("$ "))
			_, seq, _ := s.Frame(0, 0)
			k := &kindStats{}
			for i := 0; i < 1000; i++ {
				t0 := time.Now()
				f, _, _ := s.Frame(s.Epoch(), seq)
				k.enc = append(k.enc, time.Since(t0))
				k.raw += len(f)
				k.frames++
			}
			p.Close()
			add("idle", k)
		}
		// The whole screen, for a reader that has nothing.
		{
			p := NewPool(Limits{})
			s, _ := p.New(benchCols, benchRows)
			var b strings.Builder
			for i := 0; i < benchRows; i++ {
				if i > 0 {
					b.WriteString("\r\n")
				}
				b.WriteString(codeLine(rng, i))
			}
			s.Write([]byte(b.String()))
			s.Frame(0, 0)
			k := &kindStats{}
			for i := 0; i < 200; i++ {
				// A new reader each time: the frame is made again, not kept.
				r := s.frames.Load()
				r.mu.Lock()
				clear(r.built)
				r.mu.Unlock()
				t0 := time.Now()
				f, _, _ := s.Frame(0, 0)
				k.enc = append(k.enc, time.Since(t0))
				k.raw += len(f)
				k.zip += newDeflater().add(f)
				k.frames++
				k.streamRaw += len(b.String())
				k.stream += newDeflater().add([]byte(b.String()))
			}
			p.Close()
			add("whole screen (code)", k)
		}
		// vim scrolling a line at a time: a region, a new line at its foot.
		{
			k := &kindStats{}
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
			framesOf(t, benchCols, benchRows, out, places, k)
			add("vim scroll a line", k)
		}
		// A flood, a frame after every 64 KiB of it.
		{
			k := &kindStats{}
			out := floodOutput(rng, 16<<20)
			var places []int
			for at := 64 << 10; at < len(out); at += 64 << 10 {
				places = append(places, at)
			}
			framesOf(t, benchCols, benchRows, out, places, k)
			add("flood, 64 KiB a frame", k)
		}
		// The recordings, a frame at each idle place and after every 4 KiB.
		for _, rec := range corpus {
			if !slices.Contains([]string{"shell", "vim", "htop", "wide", "scrollback"}, rec.Name) {
				continue
			}
			var places []int
			for at := 4096; at < len(rec.data); at += 4096 {
				places = append(places, at)
			}
			places = append(places, rec.Cuts...)
			places = append(places, len(rec.data))
			slices.Sort(places)
			places = slices.Compact(places)
			k := &kindStats{}
			framesOf(t, rec.Cols, rec.Rows, rec.data, places, k)
			add(fmt.Sprintf("%s.rec %dx%d", rec.Name, rec.Cols, rec.Rows), k)
		}
	}
	var b strings.Builder
	b.WriteString("\n| frames of | frames | encode p50 | encode p99 | raw B/frame | deflated B/frame | byte stream B | its deflated B |\n|---|---|---|---|---|---|---|---|\n")
	for _, name := range order {
		for i, k := range results[name] {
			b.WriteString(k.row(fmt.Sprintf("%s #%d", name, i+1)) + "\n")
		}
	}
	t.Log(b.String())

	// How fast a program prints while readers take 60 frames a second.
	b.Reset()
	b.WriteString("\n| readers | run | output MB/s | frames/s each | frame KB/s each | frame p50 | frame p99 |\n|---|---|---|---|---|---|---|\n")
	out := floodOutput(rand.New(rand.NewPCG(9, 9)), 64<<20)
	for _, readers := range []int{0, 1, 8} {
		for run := 0; run < runs; run++ {
			mbs, fps, kbs, p50, p99 := floodRows(t, out, readers)
			fmt.Fprintf(&b, "| %d | %d | %.1f | %.1f | %.1f | %.0f µs | %.0f µs |\n", readers, run+1, mbs, fps, kbs, p50, p99)
		}
	}
	t.Log(b.String())
	load, _ = os.ReadFile("/proc/loadavg")
	t.Logf("load average at the end: %s", strings.TrimSpace(string(load)))
}

// floodRows writes output as fast as the terminal takes it for three seconds,
// while readers each ask for a frame every 16.7 ms.
func floodRows(t *testing.T, out []byte, readers int) (mbs, fps, kbs, p50, p99 float64) {
	p := NewPool(Limits{})
	defer p.Close()
	s, err := p.New(benchCols, benchRows)
	if err != nil {
		t.Fatal(err)
	}
	var stop atomic.Bool
	var wg sync.WaitGroup
	var mu sync.Mutex
	var lat []time.Duration
	var frames, bytes atomic.Int64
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
				f, n, err := s.Frame(s.Epoch(), seq)
				d := time.Since(t0)
				if err != nil {
					t.Error(err)
					return
				}
				if f != nil {
					seq = n
					frames.Add(1)
					bytes.Add(int64(len(f)))
					mine = append(mine, d)
				}
			}
			mu.Lock()
			lat = append(lat, mine...)
			mu.Unlock()
		}()
	}
	t0 := time.Now()
	written := 0
	for time.Since(t0) < 3*time.Second {
		at := written % (len(out) - 65536)
		s.Write(out[at : at+65536])
		written += 65536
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
		kbs = float64(bytes.Load()) / el / float64(readers) / 1e3
	}
	return float64(written) / el / 1e6, fps, kbs, q(0.5), q(0.99)
}
