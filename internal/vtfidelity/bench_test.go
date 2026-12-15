// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package vtfidelity

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

// A candidate is one way to run the module in pure Go.
type candidate struct {
	name string
	// start readies the runtime and returns a maker of instances, each with
	// a memory of its own.
	start func(t *testing.T) (instance func() machine, stop func())
}

// Candidates that exist only in the benchmark image register themselves here.
var moreCandidates []candidate

func wazeroCandidate(name, path, sum string) candidate {
	return candidate{name: name, start: func(t *testing.T) (func() machine, func()) {
		rt := newWazeroRuntime(t, readWasm(t, path, sum))
		return rt.instance, rt.close
	}}
}

const (
	benchCols, benchRows = 120, 40
	// The engine reads a terminal's output in pieces of about this size.
	benchWrite = 32 << 10
)

// TestBench prints what it costs to keep terminals in libghostty-vt: parse
// throughput, memory a terminal, and the snapshot's size and time. It is no
// test of anything and runs only where LEM_VT_BENCH is set
// (scripts/vt-bench.sh); every figure is of one thread.
func TestBench(t *testing.T) {
	if os.Getenv("LEM_VT_BENCH") == "" {
		t.Skip("LEM_VT_BENCH is not set (scripts/vt-bench.sh)")
	}
	cands := []candidate{wazeroCandidate("wazero, published -small module", wasmPath, wasmSHA256)}
	if p := os.Getenv("LEM_VT_WASM_FAST"); p != "" {
		cands = append(cands, wazeroCandidate("wazero, published fast module", p, ""))
	}
	if p := os.Getenv("LEM_VT_WASM_NOSIMD"); p != "" {
		cands = append(cands, wazeroCandidate("wazero, -small built without SIMD", p, ""))
	}
	cands = append(cands, moreCandidates...)

	corpus := func(name string) []byte {
		b, err := os.ReadFile(filepath.Join(corpusDir, name+".rec"))
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	styled := corpus("scrollback")
	// vim's recording up to its last idle moment on the alternate screen.
	var vimScreen []byte
	m, _ := loadManifest(t)
	for _, rec := range m.Recordings {
		if rec.Name == "vim" {
			vimScreen = corpus("vim")[:rec.Cuts[len(rec.Cuts)-2]]
		}
	}
	inputs := []struct {
		name string
		data []byte
		mib  int
	}{
		{"typical (shell, vim, htop)", bytes.Join([][]byte{corpus("shell"), corpus("vim"), corpus("htop")}, nil), 64},
		{"styled lines", styled, 64},
		{"plain text", plainText(), 64},
		{"flood (`yes`)", bytes.Repeat([]byte("y\n"), 1<<20), 64},
	}

	labels := []string{"ready: compile, then an instance"}
	for _, in := range inputs {
		labels = append(labels, "parse: "+in.name)
	}
	labels = append(labels,
		"a terminal with 5,000 styled rows: library's pages / linear memory / process RSS",
		"a terminal with 10,000 styled rows: library's pages / linear memory / process RSS",
		"8 terminals in one instance, 10,000 rows each: a terminal",
		"snapshot of 5,000 rows: size, time",
		"the same under a full-screen program, which takes a copy of the terminal first",
	)
	var names []string
	var columns [][]string
	var reference []byte
	for _, c := range cands {
		t0 := time.Now()
		instance, stop := c.start(t)
		ready := time.Since(t0)
		t0 = time.Now()
		instance().close()
		col := []string{fmt.Sprintf("%s, then %s", ms(ready), ms(time.Since(t0)))}

		for _, in := range inputs {
			col = append(col, fmt.Sprintf("%.1f MB/s", throughput(instance, in.data, in.mib<<20)))
		}
		for _, rows := range []int{5000, 10000} {
			lib, mem, rss := memoryPerTerminal(instance, styled, rows)
			col = append(col, fmt.Sprintf("%s / %s / %s", mb(lib), mb(mem), mb(rss)))
		}
		col = append(col, sharedMemory(instance, styled, 10000, 8))

		m := instance()
		term := filled(m, styled, 5000)
		var snap []byte
		timed := func() time.Duration {
			times := make([]time.Duration, 5)
			for i := range times {
				t0 := time.Now()
				snap = term.snapshot()
				times[i] = time.Since(t0)
			}
			sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
			return times[len(times)/2]
		}
		d := timed()
		col = append(col, fmt.Sprintf("%s, %s (%d rows held)", mb(uint64(len(snap))), ms(d), term.totalRows()))
		primary := snap
		term.write(vimScreen)
		if !term.alternate() {
			t.Fatal("the vim recording is not on the alternate screen where the benchmark cuts it")
		}
		d = timed()
		col = append(col, fmt.Sprintf("%s, %s", mb(uint64(len(snap))), ms(d)))
		if reference == nil {
			reference = primary
		} else if !bytes.Equal(reference, primary) {
			t.Errorf("%s: its snapshot differs from the first candidate's", c.name)
		}
		m.close()
		stop()
		names = append(names, c.name)
		columns = append(columns, col)
	}

	// A candidate a column: the rows are what is compared.
	var b strings.Builder
	fmt.Fprintf(&b, "libghostty-vt 1.0.2 in pure Go (%s), %s/%s, one thread, a %dx%d terminal, %d KiB writes\n\n",
		runtime.Version(), runtime.GOOS, runtime.GOARCH, benchCols, benchRows, benchWrite>>10)
	b.WriteString("| | " + strings.Join(names, " | ") + " |\n|---|" + strings.Repeat("---|", len(names)) + "\n")
	for i, l := range labels {
		b.WriteString("| " + l + " |")
		for _, col := range columns {
			b.WriteString(" " + col[i] + " |")
		}
		b.WriteString("\n")
	}
	fmt.Print("\n" + b.String() + "\n")
}

func ms(d time.Duration) string { return fmt.Sprintf("%.0f ms", float64(d.Microseconds())/1000) }
func mb(n uint64) string        { return fmt.Sprintf("%.1f MB", float64(n)/1e6) }

// plainText is what `cat` of a text file sends: lines of words, no escapes.
func plainText() []byte {
	var b bytes.Buffer
	words := strings.Fields("the terminal keeps each row of the screen and of the scrollback in pages of cells and styles")
	for i := 0; b.Len() < 1<<20; i++ {
		n := 4 + i%11
		for k := 0; k < n; k++ {
			b.WriteString(words[(i+k*7)%len(words)])
			b.WriteByte(' ')
		}
		b.WriteString(strconv.Itoa(i))
		b.WriteString("\r\n")
	}
	return b.Bytes()
}

// The scrollback a benchmarked terminal keeps: more than the frame's 5,000
// rows.
const scrollbackLines = 10000

// throughput parses data again and again until total bytes have gone in,
// three times over, and gives the middle rate in MB/s.
func throughput(instance func() machine, data []byte, total int) float64 {
	rates := make([]float64, 3)
	for i := range rates {
		m := instance()
		term := newVT(m).newTerminal(benchCols, benchRows, scrollbackLines)
		n := 0
		t0 := time.Now()
		for n < total {
			for off := 0; off < len(data); off += benchWrite {
				end := min(off+benchWrite, len(data))
				term.write(data[off:end])
				n += end - off
			}
		}
		rates[i] = float64(n) / 1e6 / time.Since(t0).Seconds()
		m.close()
	}
	sort.Float64s(rates)
	return rates[1]
}

// filled is a terminal whose scrollback holds rows rows of the styled lines.
func filled(m machine, styled []byte, rows int) *terminal {
	term := newVT(m).newTerminal(benchCols, benchRows, uint32(rows))
	for term.scrollbackRows() < rows {
		before := term.scrollbackRows()
		term.write(styled)
		if term.scrollbackRows() == before {
			break // the limit is kept in whole pages, so it can sit just under rows
		}
	}
	return term
}

// memoryPerTerminal fills eight terminals, an instance each, and gives per
// terminal: the library's own count of the bytes its pages hold, the
// instance's linear memory, and the growth of the process's resident set.
func memoryPerTerminal(instance func() machine, styled []byte, rows int) (lib, mem, rss uint64) {
	const n = 8
	before := residentSet()
	ms := make([]machine, n)
	for i := range ms {
		ms[i] = instance()
		term := filled(ms[i], styled, rows)
		lib += term.residentBytes()
		mem += uint64(ms[i].memBytes())
	}
	after := residentSet()
	for _, m := range ms {
		m.close()
	}
	if after > before {
		rss = after - before
	}
	return lib / n, mem / n, rss / n
}

// sharedMemory fills n terminals in one instance.
func sharedMemory(instance func() machine, styled []byte, rows, n int) string {
	before := residentSet()
	m := instance()
	v := newVT(m)
	for i := 0; i < n; i++ {
		term := v.newTerminal(benchCols, benchRows, uint32(rows))
		for term.scrollbackRows() < rows {
			was := term.scrollbackRows()
			term.write(styled)
			if term.scrollbackRows() == was {
				break
			}
		}
	}
	mem := uint64(m.memBytes())
	after := residentSet()
	m.close()
	var rss uint64
	if after > before {
		rss = after - before
	}
	return fmt.Sprintf("%s memory, %s RSS a terminal", mb(mem/uint64(n)), mb(rss/uint64(n)))
}

// residentSet is the process's resident memory after a collection that
// returns what it can to the system.
func residentSet() uint64 {
	debug.FreeOSMemory()
	b, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return 0
	}
	for _, l := range strings.Split(string(b), "\n") {
		if f := strings.Fields(l); len(f) >= 2 && f[0] == "VmRSS:" {
			kb, _ := strconv.ParseUint(f[1], 10, 64)
			return kb << 10
		}
	}
	return 0
}
