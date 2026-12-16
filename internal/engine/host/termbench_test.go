// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"context"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime/pprof"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
)

// What the engine's whole terminal path costs with no browser in it: a shell's output through
// the holder, the emulator, the manager's attachment, the stream's credit and a real data
// channel to a peer in this process that only counts. A measurement, not a check, of the
// machine it runs on; the gate does not run it.
//
//	scripts/go-test.sh -v -run '^TestTermPathBench$' ./internal/engine/host/ -termpath text
//
// The loads: text and flood are megabytes of output (the end-to-end measurement's mixed text
// and its lines of y), keys is a key to its echo. With -cpuprofile, what runs for the peer
// carries the label side=browser.
var (
	termPath     = flag.String("termpath", "", "measure the terminal path: text, flood or keys")
	termPathMB   = flag.Int("termpath.mb", 32, "megabytes of output for text and flood")
	termPathRate = flag.Float64("termpath.rate", 0, "the peer takes no more than this many MiB/s, as a browser that parses does; 0 for no bound")
)

var termBenchWords = strings.Fields("build compile link cache module request response worker queue stream frame " +
	"packet buffer session terminal render parse commit merge branch deploy listen accept connect " +
	"error warning info debug trace ok done skipped passed failed 200 404 500 12ms 3.4s 87% " +
	"src/main.go:42 internal/engine/host.go:318 ./cmd/lem node_modules/.bin/vite /usr/local/bin " +
	"größe naïve café 設定 端末 出力 ├── └── │ → ✓ ✗")

func termBenchText(size int) []byte {
	var b bytes.Buffer
	x := uint32(0x2545f491)
	next := func() uint32 {
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		return x
	}
	for n := 1; b.Len() < size; n++ {
		fmt.Fprintf(&b, "%07d ", n)
		colour := next()%8 == 0
		if colour {
			fmt.Fprintf(&b, "\x1b[%dm", 31+next()%6)
		}
		for i, k := 0, 2+int(next()%12); i < k; i++ {
			if i > 0 {
				b.WriteByte(' ')
			}
			b.WriteString(termBenchWords[next()%uint32(len(termBenchWords))])
		}
		if colour {
			b.WriteString("\x1b[0m")
		}
		b.WriteByte('\n')
	}
	return b.Bytes()
}

// termSink is the peer's end of one terminal stream: it takes every frame, grants credit as
// the frame's own code does, half a window at a time, and counts.
type termSink struct {
	b        *browser
	stream   uint32
	consumed uint64
	granted  uint64
	// Output only: the payloads after their tag.
	output int64
	sizes  []int
	tail   []byte
	// The peer's pace.
	rate  float64
	began time.Time
	paced int64
}

func (s *termSink) take(f swsp.Frame) (out []byte) {
	if f.StreamID != s.stream || f.IsSYN() {
		return nil
	}
	n := uint64(len(f.Payload))
	if s.rate > 0 && n > 0 {
		if s.began.IsZero() {
			s.began = time.Now()
		}
		s.paced += int64(n)
		if ahead := time.Duration(float64(s.paced)/(s.rate*(1<<20))*float64(time.Second)) - time.Since(s.began); ahead > 0 {
			time.Sleep(ahead)
		}
	}
	s.consumed += n
	if s.consumed-s.granted >= swsp.StreamWindowUpdateThreshold {
		s.granted = s.consumed
		s.b.send(0, swsp.FlagSYN, []byte(fmt.Sprintf(`{"type":"window_update","stream_id":%d,"max_bytes":%d}`, s.stream, s.consumed+swsp.InitialStreamWindow)))
	}
	if len(f.Payload) > 1 && f.Payload[0] == tagStdout {
		s.output += int64(len(f.Payload) - 1)
		s.sizes = append(s.sizes, len(f.Payload)-1)
		return f.Payload[1:]
	}
	return nil
}

// until takes frames until the output holds mark, or d has passed.
func (s *termSink) until(mark string, d time.Duration) bool {
	deadline := time.After(d)
	for {
		select {
		case f := <-s.b.frames:
			out := s.take(f)
			if out == nil {
				continue
			}
			s.tail = append(s.tail, out...)
			if bytes.Contains(s.tail, []byte(mark)) {
				s.tail = s.tail[:0]
				return true
			}
			s.tail = append(s.tail[:0], s.tail[max(0, len(s.tail)-len(mark)):]...)
		case <-deadline:
			return false
		}
	}
}

// quiet takes frames until none has come for d.
func (s *termSink) quiet(d time.Duration) {
	for {
		select {
		case f := <-s.b.frames:
			s.take(f)
		case <-time.After(d):
			s.tail = s.tail[:0]
			return
		}
	}
}

func cpuOf(t *testing.T) time.Duration {
	var ru syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &ru); err != nil {
		t.Fatal(err)
	}
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

func quantile(d []time.Duration, q float64) time.Duration {
	return d[min(len(d)-1, int(float64(len(d))*q))]
}

func TestTermPathBench(t *testing.T) {
	if *termPath == "" {
		t.Skip("a measurement: run with -termpath text, flood or keys")
	}
	h := newHarness(t, harnessOpts{real: true})
	id := h.realTerminal()
	// The peer's goroutines are started from this one and from the one its offer comes on.
	side := pprof.WithLabels(context.Background(), pprof.Labels("side", "browser"))
	var b *browser
	pprof.Do(side, pprof.Labels(), func(context.Context) {
		b = h.establish(browserOpts{res: id, mangleOffer: func(sdp string) string {
			pprof.SetGoroutineLabels(side)
			return sdp
		}})
	})
	b.termOpen(1, fmt.Sprintf(`{"type":"terminal","resource":%q,"mode":"control","cols":167,"rows":46}`, id))
	sink := &termSink{b: b, stream: 1}
	typed := func(text string) { b.send(1, swsp.FlagDAT, stdin(text)) }
	typed("echo READY$((40+2))\n")
	if !sink.until("READY42", 20*time.Second) {
		t.Fatal("the shell never answered")
	}
	sink.quiet(200 * time.Millisecond)

	switch *termPath {
	case "text", "flood":
		size := *termPathMB << 20
		var load []byte
		if *termPath == "text" {
			load = termBenchText(size)
		} else {
			load = bytes.Repeat([]byte("y\n"), size/2)
		}
		file := filepath.Join(t.TempDir(), "load")
		if err := os.WriteFile(file, load, 0o644); err != nil {
			t.Fatal(err)
		}
		sink.rate = *termPathRate
		sink.output, sink.sizes = 0, nil
		cpu, start := cpuOf(t), time.Now()
		typed("cat " + file + "; echo END$((40+2))\n")
		if !sink.until("END42", 10*time.Minute) {
			t.Fatalf("no end: %d bytes of output came", sink.output)
		}
		took, cpu := time.Since(start), cpuOf(t)-cpu
		mib := float64(len(load)) / (1 << 20)
		slices.Sort(sink.sizes)
		n := len(sink.sizes)
		st, err := h.real.hold.Client.Stats(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("%s, %.0f MiB written by the program: %.2fs, %.2f MiB/s; %.3f bytes of output a byte written; %d DATs of output, %.0f a MiB written, of %d bytes median, %d at the 10th percentile, %d at the 90th, %d the largest; this process (holder, engine and peer) %.0f ms of CPU a MiB written; the holder put off %d reads and sent %d snapshots to subscribers behind",
			*termPath, mib, took.Seconds(), mib/took.Seconds(), float64(sink.output)/float64(len(load)), n, float64(n)/mib,
			sink.sizes[n/2], sink.sizes[n/10], sink.sizes[n*9/10], sink.sizes[n-1], float64(cpu.Milliseconds())/mib, st.Pauses, st.Resyncs)
	case "keys":
		// A key is a character the shell's line discipline echoes; each is one nothing else
		// prints. The clock runs from before the send to the frame with the echo taken here.
		keys := func(name string, n int, gap time.Duration) {
			var took []time.Duration
			for i := range n {
				time.Sleep(gap)
				start := time.Now()
				typed("~")
				if !sink.until("~", 5*time.Second) {
					t.Fatalf("%s: key %d had no echo", name, i)
				}
				took = append(took, time.Since(start))
				if i%50 == 49 {
					typed("\x15")
				}
			}
			slices.Sort(took)
			t.Logf("key to echo at the peer, %s: median %v, 95th percentile %v, 99th %v, least %v, most %v of %d",
				name, quantile(took, 0.5).Round(10*time.Microsecond), quantile(took, 0.95).Round(10*time.Microsecond),
				quantile(took, 0.99).Round(10*time.Microsecond), took[0].Round(10*time.Microsecond), took[len(took)-1].Round(10*time.Microsecond), len(took))
		}
		keys("idle, a key every 30 ms", 300, 30*time.Millisecond)
		typed("\x15")
		keys("after 5 s of quiet", 6, 5*time.Second)
		typed("\x15")
		typed("while :; do echo 0000000 1234567890.1234567890.1234567890.1234567890.12345; sleep 0.01; done &\n")
		sink.until("12345", 5*time.Second)
		keys("while a loop prints a line every 10 ms or so", 300, 30*time.Millisecond)
		typed("\x15kill %1\n")
		sink.quiet(300 * time.Millisecond)
		// A flood beside the keys, with the peer taking it at a browser's pace: the echo is
		// behind whatever output was on its way.
		file := filepath.Join(t.TempDir(), "load")
		if err := os.WriteFile(file, termBenchText(64<<20), 0o644); err != nil {
			t.Fatal(err)
		}
		for _, rate := range []float64{0, 8} {
			sink.rate, sink.began, sink.paced = rate, time.Time{}, 0
			typed("cat " + file + " &\n")
			time.Sleep(500 * time.Millisecond)
			keys(fmt.Sprintf("while 64 MiB of text prints and the peer takes %v MiB/s (0: all it can)", rate), 40, 30*time.Millisecond)
			typed("\x15kill %1; wait; echo END$((40+2))\n")
			sink.rate = 0
			if !sink.until("END42", time.Minute) {
				t.Fatal("the flood never ended")
			}
			sink.quiet(300 * time.Millisecond)
		}
	default:
		t.Fatalf("-termpath is text, flood or keys, not %q", *termPath)
	}
}
