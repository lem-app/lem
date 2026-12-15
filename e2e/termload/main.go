// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Command termload is the program scripts/term-bench.sh runs inside a
// terminal: it prints the loads, asks the terminal where its cursor is and
// times the answer, and reads what the machine's processes cost. It knows
// nothing of what keeps the terminal, so the same binary measures any
// terminal server. A result is one line, TB<id>:<base64 JSON>:BT, which the
// browser side reads off the screen: base64 has no blanks, so it survives the
// wrap at the right margin.
package main

import (
	"bytes"
	"debug/buildinfo"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: termload env|stat|print|lines|query|steady [flags]")
		os.Exit(2)
	}
	fs := flag.NewFlagSet(os.Args[1], flag.ExitOnError)
	id := fs.String("id", "0", "the result's id")
	kind := fs.String("kind", "text", "print: text or yes")
	mb := fs.Float64("mb", 1, "print: megabytes (2^20 bytes)")
	n := fs.Int("n", 100, "lines: how many; query: how many round trips")
	gap := fs.Duration("gap", 10*time.Millisecond, "query: the pause between round trips")
	rate := fs.Int("rate", 0, "query, steady: lines a second printed meanwhile")
	secs := fs.Int("secs", 60, "steady: for how long")
	_ = fs.Parse(os.Args[2:])

	var out any
	var err error
	switch os.Args[1] {
	case "env":
		out = env()
	case "stat":
		out, err = stat()
	case "print":
		out, err = print(*id, *kind, *mb)
	case "lines":
		out, err = lines(*id, *n)
	case "query":
		out, err = query(*n, *gap, *rate)
	case "steady":
		steady(*rate, time.Duration(*secs)*time.Second, nil)
		return
	default:
		err = fmt.Errorf("unknown command %s", os.Args[1])
	}
	if err != nil {
		out = map[string]string{"error": err.Error()}
	}
	j, _ := json.Marshal(out)
	fmt.Printf("TB%s:%s:BT\n", *id, base64.RawURLEncoding.EncodeToString(j))
}

func read(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func env() map[string]any {
	e := map[string]any{"term": os.Getenv("TERM"), "cpus": runtime.NumCPU()}
	var u unix.Utsname
	if unix.Uname(&u) == nil {
		e["kernel"] = unix.ByteSliceToString(u.Release[:])
	}
	if p, err := exec.LookPath("lem"); err == nil {
		if bi, err := buildinfo.ReadFile(p); err == nil {
			e["engine_go"] = bi.GoVersion
		}
	}
	// Whatever keeps the terminals says its own version; none of these need exist.
	if o, err := exec.Command("tmux", "-V").Output(); err == nil {
		e["tmux"] = strings.TrimSpace(string(o))
	}
	e["cpu_max"] = read("/sys/fs/cgroup/cpu.max")
	e["memory_max"] = read("/sys/fs/cgroup/memory.max")
	if ws, err := unix.IoctlGetWinsize(1, unix.TIOCGWINSZ); err == nil {
		e["cols"], e["rows"] = ws.Col, ws.Row
	}
	return e
}

type group struct {
	N     int   `json:"n"`
	CPUms int64 `json:"cpu_ms"`
	RSSkB int64 `json:"rss_kb"`
	PSSkB int64 `json:"pss_kb"`
}

// stat sums CPU time and memory over this user's processes, grouped by what
// they are. The harness's machine shares one PID namespace between the shells
// and the engine, so a program in a terminal sees both.
func stat() (map[string]any, error) {
	dirs, err := filepath.Glob("/proc/[0-9]*")
	if err != nil {
		return nil, err
	}
	uid := uint32(os.Getuid())
	groups := map[string]*group{}
	for _, d := range dirs {
		var st unix.Stat_t
		if unix.Stat(d, &st) != nil || st.Uid != uid || filepath.Base(d) == strconv.Itoa(os.Getpid()) {
			continue
		}
		s := read(d + "/stat")
		// The name is in brackets and may hold blanks and brackets of its own.
		open, shut := strings.IndexByte(s, '('), strings.LastIndexByte(s, ')')
		if open < 0 || shut < open {
			continue
		}
		comm := s[open+1 : shut]
		f := strings.Fields(s[shut+1:])
		if len(f) < 22 {
			continue
		}
		utime, _ := strconv.ParseInt(f[11], 10, 64)
		stime, _ := strconv.ParseInt(f[12], 10, 64)
		key := comm
		// One binary under several roles (the engine, a holder) is told apart by its first word.
		if a := strings.Split(read(d+"/cmdline"), "\x00"); len(a) > 1 && filepath.Base(a[0]) == comm && a[1] != "" && a[1][0] != '-' {
			key = comm + " " + a[1]
		}
		g := groups[key]
		if g == nil {
			g = &group{}
			groups[key] = g
		}
		g.N++
		// /proc counts in USER_HZ, which Linux fixes at 100 for every architecture.
		g.CPUms += (utime + stime) * 10
		g.RSSkB += field(read(d+"/status"), "VmRSS:")
		g.PSSkB += field(read(d+"/smaps_rollup"), "Pss:")
	}
	return map[string]any{"at_ms": time.Now().UnixMilli(), "g": groups}, nil
}

func field(text, name string) int64 {
	for _, l := range strings.Split(text, "\n") {
		if strings.HasPrefix(l, name) {
			f := strings.Fields(l[len(name):])
			if len(f) > 0 {
				v, _ := strconv.ParseInt(f[0], 10, 64)
				return v
			}
		}
	}
	return 0
}

var words = strings.Fields("build compile link cache module request response worker queue stream frame " +
	"packet buffer session terminal render parse commit merge branch deploy listen accept connect " +
	"error warning info debug trace ok done skipped passed failed 200 404 500 12ms 3.4s 87% " +
	"src/main.go:42 internal/engine/host.go:318 ./cmd/lem node_modules/.bin/vite /usr/local/bin " +
	"größe naïve café 設定 端末 出力 ├── └── │ → ✓ ✗")

// The size cat and most programs hand to write at once.
const block = 128 << 10

// text is what a build or a test run prints: numbered lines of uneven length,
// some coloured, some with characters outside ASCII and some two cells wide.
// The same seed every time, so every run and every terminal server gets the
// same bytes. It sends them a block at a time and then the count of lines.
func text(size int, out chan<- []byte) int {
	var b bytes.Buffer
	x := uint32(0x2545f491)
	next := func() uint32 {
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		return x
	}
	n := 0
	for made := 0; made < size; {
		n++
		at := b.Len()
		fmt.Fprintf(&b, "%07d ", n)
		colour := next()%8 == 0
		if colour {
			fmt.Fprintf(&b, "\x1b[%dm", 31+next()%6)
		}
		for i, k := 0, 2+int(next()%12); i < k; i++ {
			if i > 0 {
				b.WriteByte(' ')
			}
			b.WriteString(words[next()%uint32(len(words))])
		}
		if colour {
			b.WriteString("\x1b[0m")
		}
		b.WriteByte('\n')
		made += b.Len() - at
		for b.Len() >= block {
			out <- bytes.Clone(b.Next(block))
		}
	}
	if b.Len() > 0 {
		out <- bytes.Clone(b.Bytes())
	}
	return n
}

// The most megabytes of one load: scripts/term-bench.sh refuses more, and a
// larger number typed at a prompt is a slip.
const mostMB = 1024

// print writes the load as fast as the terminal takes it and says how long
// that took. The bytes are made on another thread, a few megabytes ahead of
// the writes and never the whole load in memory; the clock starts once that
// lead is there, and making them is far faster than any terminal takes them,
// so the writes do not wait for it.
func print(id, kind string, mb float64) (map[string]any, error) {
	if !(mb > 0 && mb <= mostMB) {
		return nil, fmt.Errorf("-mb is above 0 and at most %d, not %v", mostMB, mb)
	}
	size := int(mb * (1 << 20))
	ahead := make(chan []byte, 32)
	count := make(chan int, 1)
	switch kind {
	case "text":
		go func() {
			n := text(size, ahead)
			close(ahead)
			count <- n
		}()
	case "yes":
		size -= size % 2
		y := bytes.Repeat([]byte("y\n"), block/2)
		go func() {
			for rest := size; rest > 0; rest -= min(rest, block) {
				ahead <- y[:min(rest, block)]
			}
			close(ahead)
			count <- size / 2
		}()
	default:
		return nil, fmt.Errorf("kind is text or yes, not %s", kind)
	}
	for len(ahead) < cap(ahead) && len(count) == 0 {
		time.Sleep(time.Millisecond)
	}
	writes, total := 0, 0
	start := time.Now()
	for rest := range ahead {
		total += len(rest)
		for len(rest) > 0 {
			w, err := unix.Write(1, rest)
			if err != nil && err != unix.EINTR && err != unix.EAGAIN {
				return nil, err
			}
			if w > 0 {
				rest = rest[w:]
				writes++
			}
		}
	}
	end := time.Now()
	// On a line of its own and short, so no width of terminal wraps it.
	fmt.Printf("TBEND%s\n", id)
	return map[string]any{
		"kind": kind, "bytes": total, "lines": <-count, "writes": writes,
		"start_ms": float64(start.UnixMicro()) / 1000, "end_ms": float64(end.UnixMicro()) / 1000,
	}, nil
}

func lines(id string, n int) (map[string]any, error) {
	if n < 0 || n > 1_000_000 {
		return nil, fmt.Errorf("-n is at most 1000000, not %d", n)
	}
	var b bytes.Buffer
	for i := 1; i <= n; i++ {
		fmt.Fprintf(&b, "H%06d the quick brown fox jumps over the lazy dog 0123456789\n", i)
	}
	size := b.Len()
	if _, err := os.Stdout.Write(b.Bytes()); err != nil {
		return nil, err
	}
	fmt.Printf("TBEND%s\n", id)
	return map[string]any{"lines": n, "bytes": size}, nil
}

// steady prints rate lines a second, of digits and points only: the keys the
// browser side types while this runs are letters, so it can tell its echo
// from this.
func steady(rate int, d time.Duration, stop <-chan struct{}) {
	if rate <= 0 {
		return
	}
	line := []byte("0000000 1234567890.1234567890.1234567890.1234567890.12345\n")
	tick := time.NewTicker(time.Second / time.Duration(rate))
	defer tick.Stop()
	var end <-chan time.Time
	if d > 0 {
		end = time.After(d)
	}
	for i := 0; ; i++ {
		select {
		case <-stop:
			return
		case <-end:
			return
		case <-tick.C:
			copy(line, fmt.Sprintf("%07d", i%10000000))
			// One write a line: the kernel keeps a write to a terminal whole, so a
			// query written meanwhile is never cut in two.
			_, _ = unix.Write(1, line)
		}
	}
}

// query times the cursor position report: the clock starts before the
// request is written and stops when the R that ends the answer has been read.
func query(n int, gap time.Duration, rate int) (map[string]any, error) {
	old, err := unix.IoctlGetTermios(0, unix.TCGETS)
	if err != nil {
		return nil, fmt.Errorf("stdin is not a terminal: %w", err)
	}
	raw := *old
	raw.Iflag &^= unix.IGNBRK | unix.BRKINT | unix.PARMRK | unix.ISTRIP | unix.INLCR | unix.IGNCR | unix.ICRNL | unix.IXON
	raw.Lflag &^= unix.ECHO | unix.ECHONL | unix.ICANON | unix.ISIG | unix.IEXTEN
	// A read gives up after two seconds, so an answer that never comes ends the run.
	raw.Cc[unix.VMIN], raw.Cc[unix.VTIME] = 0, 20
	if err := unix.IoctlSetTermios(0, unix.TCSETS, &raw); err != nil {
		return nil, err
	}
	defer func() { _ = unix.IoctlSetTermios(0, unix.TCSETS, old) }()

	stop := make(chan struct{})
	go steady(rate, 0, stop)
	defer close(stop)
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	ask := []byte("\x1b[6n")
	buf := make([]byte, 64)
	samples := make([]float64, 0, n)
	lost := 0
	late := 0
	for i := 0; i < n; i++ {
		time.Sleep(gap)
		// An answer that comes after its two seconds must not be taken for the
		// next request's: whatever is waiting is read away, and counted.
		for {
			fds := []unix.PollFd{{Fd: 0, Events: unix.POLLIN}}
			if k, err := unix.Poll(fds, 0); err == unix.EINTR {
				continue
			} else if k <= 0 {
				break
			}
			if c, _ := unix.Read(0, buf); c <= 0 {
				break
			}
			late++
		}
		t0 := time.Now()
		if _, err := unix.Write(1, ask); err != nil {
			return nil, err
		}
		got := false
		for !got {
			c, err := unix.Read(0, buf)
			if err == unix.EINTR {
				continue
			}
			if err != nil || c == 0 {
				break
			}
			got = bytes.IndexByte(buf[:c], 'R') >= 0
		}
		if !got {
			lost++
			continue
		}
		samples = append(samples, float64(time.Since(t0).Nanoseconds())/1e6)
	}
	out := summary(samples)
	out["lost"] = lost
	out["late"] = late
	out["rate"] = rate
	out["floor_ms"] = floor()
	return out, nil
}

// floor is what the clock and the two system calls cost with no terminal
// between them: a byte through a pipe and back, the median of many.
func floor() float64 {
	var p [2]int
	if unix.Pipe(p[:]) != nil {
		return -1
	}
	defer unix.Close(p[0])
	defer unix.Close(p[1])
	b := []byte("\x1b[6n")
	s := make([]float64, 0, 2000)
	for i := 0; i < 2000; i++ {
		t0 := time.Now()
		_, _ = unix.Write(p[1], b)
		_, _ = unix.Read(p[0], b)
		s = append(s, float64(time.Since(t0).Nanoseconds())/1e6)
	}
	sort.Float64s(s)
	return s[len(s)/2]
}

func summary(s []float64) map[string]any {
	out := map[string]any{"n": len(s)}
	if len(s) == 0 {
		return out
	}
	sort.Float64s(s)
	// Nearest rank: a percentile is always a value that was measured.
	pct := func(p float64) float64 { return s[max(0, int(math.Ceil(p*float64(len(s))))-1)] }
	var sum, sq float64
	for _, v := range s {
		sum += v
	}
	mean := sum / float64(len(s))
	for _, v := range s {
		sq += (v - mean) * (v - mean)
	}
	out["min"], out["p50"], out["p95"], out["p99"], out["max"] = s[0], pct(0.5), pct(0.95), pct(0.99), s[len(s)-1]
	out["mean"], out["sd"] = mean, math.Sqrt(sq/float64(len(s)))
	return out
}
