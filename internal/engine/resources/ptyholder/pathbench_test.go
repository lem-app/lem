// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

var (
	holderPath  = flag.Bool("holderpath", false, "measure the holder's output path and a key's echo (scripts/holder-bench.sh path)")
	holderProcs = flag.String("holderprocs", "0", "with -holderpath: the GOMAXPROCS values to measure at, separated by commas; 0 leaves it to the runtime")
	holderMany  = flag.Int("holdermany", 32, "with -holderpath: how many terminals the many-terminals cases have; 0 leaves them out")
)

// meter reads a subscription and keeps the size of every output event it is sent. It closes
// seen once mark has been sent as output, and tells echo of each output event's arrival.
type meter struct {
	mu    sync.Mutex
	sizes []int
	snaps int
	seen  chan struct{}
	echo  chan time.Time
	done  chan struct{}
}

func meterOf(v *View, mark string) *meter {
	m := &meter{seen: make(chan struct{}), echo: make(chan time.Time, 4096), done: make(chan struct{})}
	go func() {
		defer close(m.done)
		var tail []byte
		found := mark == ""
		for {
			ev, err := v.Next()
			if err != nil || ev.Kind == EventExit {
				return
			}
			if ev.Kind == EventSnapshot {
				m.mu.Lock()
				m.snaps++
				m.mu.Unlock()
				tail = tail[:0]
			}
			if ev.Kind != EventOutput && ev.Kind != EventSnapshot {
				continue
			}
			if ev.Kind == EventOutput {
				at := time.Now()
				m.mu.Lock()
				m.sizes = append(m.sizes, len(ev.Data))
				m.mu.Unlock()
				select {
				case m.echo <- at:
				default:
				}
			}
			if found {
				continue
			}
			tail = append(tail, ev.Data...)
			if bytes.Contains(tail, []byte(mark)) {
				found = true
				close(m.seen)
			}
			tail = append(tail[:0], tail[max(0, len(tail)-len(mark)):]...)
		}
	}()
	return m
}

// taken is the sizes kept so far, and forgets them.
func (m *meter) taken() (sizes []int, snaps int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sizes, snaps, m.sizes, m.snaps = m.sizes, m.snaps, nil, 0
	return sizes, snaps
}

// The processor time a process has had, and how much of it in the kernel; its own and not its
// children's: a holder's shells and their programs are not the holder's cost.
func cpuOfPid(t *testing.T, pid int) (all, kernel time.Duration) {
	t.Helper()
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		t.Fatal(err)
	}
	f := strings.Fields(string(b[bytes.LastIndexByte(b, ')')+1:]))
	if len(f) < 13 {
		t.Fatalf("stat of %d: %s", pid, b)
	}
	user, _ := strconv.ParseInt(f[11], 10, 64)
	sys, _ := strconv.ParseInt(f[12], 10, 64)
	// In ticks, a hundred a second on every Linux this runs on.
	return time.Duration(user+sys) * 10 * time.Millisecond, time.Duration(sys) * 10 * time.Millisecond
}

func cpuOfSelf(t *testing.T) time.Duration {
	t.Helper()
	var ru syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &ru); err != nil {
		t.Fatal(err)
	}
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

func loadAverage() string {
	b, _ := os.ReadFile("/proc/loadavg")
	f := strings.Fields(string(b))
	if len(f) == 0 {
		return "unknown"
	}
	return f[0]
}

func quantileOf(d []time.Duration, q float64) time.Duration {
	slices.Sort(d)
	return d[min(len(d)-1, int(float64(len(d))*q))]
}

// pathTerm is a terminal with its typist, read by a meter.
type pathTerm struct {
	id string
	ty *Typist
	m  *meter
}

func (h *holderProc) pathTerm(mark string) *pathTerm {
	h.t.Helper()
	id := termID()
	h.create(id)
	ty, err := h.c.Type(ctx(h.t), id)
	if err != nil {
		h.t.Fatal(err)
	}
	return &pathTerm{id: id, ty: ty, m: meterOf(&ty.View, mark)}
}

func (h *holderProc) end(ps ...*pathTerm) {
	for _, p := range ps {
		_ = h.c.Close(ctx(h.t), p.id)
		_ = p.ty.Close()
	}
	for _, p := range ps {
		<-p.m.done
	}
}

// printed runs command in each of n terminals at once and reports the path's cost from the
// commands to every typist having been sent the line after its output.
func (h *holderProc) printed(name, command string, n int, written int64) {
	t := h.t
	t.Helper()
	var ps []*pathTerm
	for range n {
		ps = append(ps, h.pathTerm("END2"))
	}
	// Each shell's prompt is behind it before the clock starts.
	time.Sleep(500 * time.Millisecond)
	for _, p := range ps {
		p.m.taken()
	}
	st0, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	holder, kernel := cpuOfPid(t, h.cmd.Process.Pid)
	self, start := cpuOfSelf(t), time.Now()
	for _, p := range ps {
		if err := p.ty.Input([]byte(command + "; echo END$((1+1))\n")); err != nil {
			t.Fatal(err)
		}
	}
	for _, p := range ps {
		select {
		case <-p.m.seen:
		case <-time.After(10 * time.Minute):
			t.Fatalf("%s: no end in ten minutes", name)
		}
	}
	took := time.Since(start)
	holder1, kernel1 := cpuOfPid(t, h.cmd.Process.Pid)
	holder, kernel, self = holder1-holder, kernel1-kernel, cpuOfSelf(t)-self
	st1, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	var sizes []int
	resyncs := 0
	for _, p := range ps {
		s, snaps := p.m.taken()
		sizes = append(sizes, s...)
		resyncs += snaps
	}
	h.end(ps...)
	slices.Sort(sizes)
	mib := float64(written) * float64(n) / (1 << 20)
	t.Logf("%s, %d at once, %.0f MiB written: %.2fs, %.2f MiB/s; %.0f output frames a MiB written, of %d bytes median, %d at the 90th percentile, %d the largest; the holder %.0f ms of CPU a MiB written (%.0f in the kernel), the subscribers' process %.0f; %d reads put off, %d snapshots to subscribers behind; load %s",
		name, n, mib, took.Seconds(), mib/took.Seconds(), float64(len(sizes))/mib, sizes[len(sizes)/2], sizes[len(sizes)*9/10], sizes[len(sizes)-1],
		float64(holder.Milliseconds())/mib, float64(kernel.Milliseconds())/mib, float64(self.Milliseconds())/mib, st1.Pauses-st0.Pauses, resyncs, loadAverage())
}

// echoed is a key to its echo: from the typist's input to the output that holds the
// terminal's echo of it having been read from the subscription. The terminal echoes by itself,
// so no program's turn to run is in the figure.
func (h *holderProc) echoed(name string) {
	t := h.t
	t.Helper()
	const keys = 400
	p := h.pathTerm("armed1")
	if err := p.ty.Input([]byte("stty raw; echo armed$((1)); cat >/dev/null\n")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-p.m.seen:
	case <-time.After(30 * time.Second):
		t.Fatalf("%s: the terminal was not ready", name)
	}
	time.Sleep(300 * time.Millisecond)
	for len(p.m.echo) > 0 {
		<-p.m.echo
	}
	var took []time.Duration
	for range keys {
		start := time.Now()
		if err := p.ty.Input([]byte("k")); err != nil {
			t.Fatal(err)
		}
		select {
		case at := <-p.m.echo:
			took = append(took, at.Sub(start))
		case <-time.After(10 * time.Second):
			t.Fatalf("%s: no echo of a key in ten seconds", name)
		}
		time.Sleep(3 * time.Millisecond)
	}
	h.end(p)
	t.Logf("a key to its echo at the subscriber, %s: median %v, 99th percentile %v, most %v of %d; load %s",
		name, quantileOf(took, 0.5).Round(time.Microsecond), quantileOf(took, 0.99).Round(time.Microsecond),
		took[len(took)-1].Round(time.Microsecond), keys, loadAverage())
}

// flooding is n terminals that print without end, each read by its typist.
func (h *holderProc) flooding(n int) []*pathTerm {
	h.t.Helper()
	var ps []*pathTerm
	for range n {
		p := h.pathTerm("")
		if err := p.ty.Input([]byte("yes\n")); err != nil {
			h.t.Fatal(err)
		}
		ps = append(ps, p)
	}
	time.Sleep(time.Second)
	return ps
}

// The path of a program's output through a holder on the emulator, and of a key to its echo,
// measured from outside the holder's process: how many frames a subscriber is sent and of what
// size, how fast, and at what cost in processor time, for text and for a flood of short
// lines; and how long a key's echo takes on an idle holder, beside a terminal that floods and
// among many terminals. Each is measured at every GOMAXPROCS asked for, of the holder and of
// this process, which stands where the engine does. The figures are of the machine it runs on,
// so nothing is held to them and the gate does not run it.
func TestHolderPathBench(t *testing.T) {
	if !*holderPath {
		t.Skip("run by scripts/holder-bench.sh path")
	}
	const floodBytes = 32 << 20
	text := typicalOutput(400000)
	small := typicalOutput(60000)
	was := runtime.GOMAXPROCS(0)
	defer runtime.GOMAXPROCS(was)
	for _, v := range strings.Split(*holderProcs, ",") {
		procs, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || procs < 0 {
			t.Fatalf("-holderprocs: %q", v)
		}
		name := "GOMAXPROCS left to the runtime"
		if procs > 0 {
			name = fmt.Sprintf("GOMAXPROCS %d", procs)
		}
		t.Run(name, func(t *testing.T) {
			runtime.GOMAXPROCS(was)
			if procs > 0 {
				runtime.GOMAXPROCS(procs)
			}
			h := startHolder(t, func(tc *testConfig) {
				tc.Real, tc.Bare = true, true
				if procs > 0 {
					tc.Env = append(tc.Env, "GOMAXPROCS="+strconv.Itoa(procs))
				}
			})
			home := filepath.Join(h.root, "home")
			for file, b := range map[string][]byte{"text": text, "small": small} {
				if err := os.WriteFile(filepath.Join(home, file), b, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			t.Logf("%d CPUs; this process runs on %d at once", runtime.NumCPU(), runtime.GOMAXPROCS(0))
			h.printed("text", "cat text", 1, int64(len(text)))
			h.printed("a flood of short lines", fmt.Sprintf("yes | head -c %d", floodBytes), 1, floodBytes)
			h.echoed("idle")
			beside := h.flooding(1)
			h.echoed("beside a terminal that floods")
			h.end(beside...)
			if n := *holderMany; n > 0 {
				h.printed("text", "cat small", n, int64(len(small)))
				h.printed("a flood of short lines", fmt.Sprintf("yes | head -c %d", floodBytes/16), n, floodBytes/16)
				var idle []*pathTerm
				for range n {
					idle = append(idle, h.pathTerm(""))
				}
				h.echoed(fmt.Sprintf("among %d idle terminals", n))
				h.end(idle...)
				busy := h.flooding(n)
				h.echoed(fmt.Sprintf("beside %d terminals that flood", n))
				h.end(busy...)
			}
		})
	}
}
