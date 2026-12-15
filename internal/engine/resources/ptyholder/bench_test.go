// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bufio"
	"bytes"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

var holderBench = flag.Bool("holderbench", false, "measure the holder on the emulator (scripts/holder-bench.sh)")

// The test binary, run in a terminal with this set, asks the terminal where its cursor is
// again and again and writes how long each answer took to the file named.
const probeEnv = "LEM_HOLDER_TEST_PROBE"

const probes = 400

func probeMain(to string) int {
	in := bufio.NewReader(os.Stdin)
	var took []string
	for range probes {
		start := time.Now()
		if _, err := os.Stdout.WriteString("\x1b[6n"); err != nil {
			return 2
		}
		for {
			b, err := in.ReadByte()
			if err != nil {
				return 2
			}
			if b == 'R' {
				break
			}
		}
		took = append(took, strconv.FormatInt(int64(time.Since(start)), 10))
		time.Sleep(2 * time.Millisecond)
	}
	if os.WriteFile(to+".part", []byte(strings.Join(took, "\n")), 0o600) != nil || os.Rename(to+".part", to) != nil {
		return 2
	}
	return 0
}

// drain reads a subscription to its end and counts what it was sent, as output and as
// snapshots. It closes seen once mark has been sent, in either.
type drain struct {
	output, snapshots, snapshotBytes int64
	seen                             chan struct{}
	done                             chan struct{}
}

func drainOf(v *View, mark string) *drain {
	d := &drain{seen: make(chan struct{}), done: make(chan struct{})}
	go func() {
		defer close(d.done)
		var tail []byte
		found := false
		for {
			ev, err := v.Next()
			if err != nil || ev.Kind == EventExit {
				return
			}
			switch ev.Kind {
			case EventOutput:
				d.output += int64(len(ev.Data))
			case EventSnapshot:
				d.snapshots++
				d.snapshotBytes += int64(len(ev.Data))
				tail = tail[:0]
			default:
				continue
			}
			if found || mark == "" {
				continue
			}
			tail = append(tail, ev.Data...)
			if bytes.Contains(tail, []byte(mark)) {
				found = true
				close(d.seen)
			}
			tail = append(tail[:0], tail[max(0, len(tail)-len(mark)):]...)
		}
	}()
	return d
}

// What a build or a listing prints: lines of some length, most with a colour or two.
func typicalOutput(lines int) []byte {
	var b bytes.Buffer
	for i := range lines {
		switch i % 4 {
		case 0:
			fmt.Fprintf(&b, "\x1b[32mok\x1b[0m  \tgithub.com/example/project/internal/pkg%04d\t%d.%03ds\n", i%10000, i%7, i%1000)
		case 1:
			fmt.Fprintf(&b, "-rw-r--r-- 1 user group %8d Jan %2d 12:%02d \x1b[1;34mfile-%06d.txt\x1b[0m\n", i*37%1000000, i%28+1, i%60, i)
		case 2:
			fmt.Fprintf(&b, "%06d  the quick brown fox jumps over the lazy dog, again and again and again\n", i)
		default:
			fmt.Fprintf(&b, "\x1b[33mwarning\x1b[0m: line %06d: unused variable \x1b[1m`value_%d`\x1b[0m in function main\n", i, i%100)
		}
	}
	return b.Bytes()
}

func rssOf(t *testing.T, pid int) int64 {
	t.Helper()
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`VmRSS:\s+(\d+) kB`).FindSubmatch(b)
	if m == nil {
		t.Fatalf("no VmRSS in %s", b)
	}
	kb, _ := strconv.ParseInt(string(m[1]), 10, 64)
	return kb << 10
}

func quantiles(t *testing.T, file string) (median, p99, worst time.Duration) {
	t.Helper()
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var all []time.Duration
	for _, l := range strings.Fields(string(b)) {
		n, _ := strconv.ParseInt(l, 10, 64)
		all = append(all, time.Duration(n))
	}
	if len(all) != probes {
		t.Fatalf("%d answers of %d", len(all), probes)
	}
	slices.Sort(all)
	return all[len(all)/2], all[len(all)*99/100], all[len(all)-1]
}

// The holder with the emulator, as the command runs the pair, measured from outside: a
// program's output to a typist, the terminal's answer to a program's question, a viewer's
// first snapshot, and the memory a terminal takes. The figures are of the machine it runs
// on, so nothing is held to them and the gate does not run it.
func TestHolderBench(t *testing.T) {
	if !*holderBench {
		t.Skip("run by scripts/holder-bench.sh")
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	h := startHolder(t, func(tc *testConfig) {
		tc.Real, tc.Bare = true, true
		// Viewers one after another, each with a snapshot of its own.
		tc.Limits.ViewerSnapshotGap = time.Nanosecond
	})
	home := filepath.Join(h.root, "home")
	pid := h.cmd.Process.Pid

	// Memory: the holder's own, before any terminal and with a number of idle ones.
	const idle = 50
	before := rssOf(t, pid)
	var ids []string
	for range idle {
		id := termID()
		h.create(id)
		ids = append(ids, id)
	}
	waitFor(t, "each shell's prompt", func() bool {
		for _, id := range ids {
			if h.status(id).Output == 0 {
				return false
			}
		}
		return true
	})
	time.Sleep(2 * time.Second)
	st, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	after := rssOf(t, pid)
	t.Logf("memory: the holder alone %.1f MiB resident; with %d idle 80x24 terminals %.1f MiB: %.0f KiB a terminal resident, %.0f KiB a terminal by the screens' own account",
		float64(before)/(1<<20), idle, float64(after)/(1<<20), float64(after-before)/idle/1024, float64(st.Screens)/idle/1024)
	for _, id := range ids {
		if err := h.c.Close(ctx(t), id); err != nil {
			t.Fatal(err)
		}
	}

	// Throughput: from the command to the typist having been sent the line after it.
	typical := typicalOutput(500000)
	if err := os.WriteFile(filepath.Join(home, "typical"), typical, 0o600); err != nil {
		t.Fatal(err)
	}
	const flood = 64 << 20
	for _, c := range []struct {
		name, command string
		bytes         int
	}{
		{"typical output", "cat typical", len(typical) + bytes.Count(typical, []byte("\n"))},
		{"a flood (yes)", fmt.Sprintf("yes | head -c %d", flood), flood + flood/2},
	} {
		id := termID()
		h.create(id)
		ty, err := h.c.Type(ctx(t), id)
		if err != nil {
			t.Fatal(err)
		}
		d := drainOf(&ty.View, "END2")
		start := time.Now()
		if err := ty.Input([]byte(c.command + "; echo END$((1+1))\n")); err != nil {
			t.Fatal(err)
		}
		select {
		case <-d.seen:
		case <-time.After(10 * time.Minute):
			t.Fatalf("%s: no end in ten minutes", c.name)
		}
		took := time.Since(start)
		out := h.status(id).Output
		ty.Close()
		<-d.done
		t.Logf("throughput, %s: %.1f MiB from the PTY in %.2fs: %.1f MiB/s; the typist was sent %.1f MiB of it as output and %d snapshots (%.1f MiB)",
			c.name, float64(out)/(1<<20), took.Seconds(), float64(out)/(1<<20)/took.Seconds(), float64(d.output)/(1<<20), d.snapshots-1, float64(d.snapshotBytes)/(1<<20))
		if int(out) < c.bytes {
			t.Errorf("%s: %d bytes reached the screen, the program wrote %d", c.name, out, c.bytes)
		}
		if err := h.c.Close(ctx(t), id); err != nil {
			t.Fatal(err)
		}
	}

	// A question and its answer, as the program that asks sees it: idle, and while another
	// program fills the same terminal.
	for _, c := range []struct{ name, also string }{
		{"idle", ""},
		{"under output", "yes | head -c 2000000000 & "},
	} {
		id := termID()
		h.create(id)
		ty, err := h.c.Type(ctx(t), id)
		if err != nil {
			t.Fatal(err)
		}
		d := drainOf(&ty.View, "")
		file := filepath.Join(home, "probe-"+strings.ReplaceAll(c.name, " ", "-"))
		if err := ty.Input([]byte("stty raw -echo; " + c.also + probeEnv + "=" + file + " exec " + self + "\n")); err != nil {
			t.Fatal(err)
		}
		was := h.status(id).Output
		start := time.Now()
		waitFor(t, "the answers", func() bool { _, err := os.Stat(file); return err == nil })
		rate := float64(h.status(id).Output-was) / (1 << 20) / time.Since(start).Seconds()
		median, p99, worst := quantiles(t, file)
		t.Logf("a cursor-position question to its answer at the PTY, %s (%.1f MiB/s of output meanwhile): median %v, 99th percentile %v, worst %v of %d",
			c.name, rate, median.Round(time.Microsecond), p99.Round(time.Microsecond), worst.Round(time.Microsecond), probes)
		_ = h.c.Close(ctx(t), id)
		ty.Close()
		<-d.done
	}

	// A viewer's first snapshot of a terminal with 5,000 rows behind it.
	const rows = 5000
	if err := os.WriteFile(filepath.Join(home, "rows"), typicalOutput(rows), 0o600); err != nil {
		t.Fatal(err)
	}
	id := termID()
	h.create(id)
	ty, err := h.c.Type(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	d := drainOf(&ty.View, "END2")
	if err := ty.Input([]byte("cat rows; echo END$((1+1))\n")); err != nil {
		t.Fatal(err)
	}
	<-d.seen
	var took []time.Duration
	var size, kept int
	for range 30 {
		start := time.Now()
		v, err := h.c.View(ctx(t), id)
		if err != nil {
			t.Fatal(err)
		}
		ev, err := v.Next()
		took = append(took, time.Since(start))
		v.Close()
		if err != nil || ev.Kind != EventSnapshot {
			t.Fatalf("a viewer's first event: %+v, %v", ev.Kind, err)
		}
		size, kept = len(ev.Data), bytes.Count(ev.Data, []byte("\r\n"))
	}
	slices.Sort(took)
	t.Logf("attach to a terminal with %d rows printed: a snapshot of %.2f MiB and %d rows, from the connection to its last byte in median %v, least %v, most %v of %d",
		rows, float64(size)/(1<<20), kept, took[len(took)/2].Round(10*time.Microsecond), took[0].Round(10*time.Microsecond), took[len(took)-1].Round(10*time.Microsecond), len(took))
	ty.Close()
	<-d.done
}
