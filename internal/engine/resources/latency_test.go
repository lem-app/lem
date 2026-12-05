// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package resources

import (
	"context"
	"fmt"
	mrand "math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"runtime/pprof"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/term"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/protocol"
)

// The latency harness: an attachment as the engine opens one, with the
// program-copy watch on or off, a load in the terminal's panes, and probes
// whose round trip is timed at the attachment's own reader (what the page
// is sent). The load and the probes' far end are this test binary run as
// a helper (TestMain, LEM_TEST_LOADGEN), so they need nothing but tmux.
//
// Markers in the output: 'x' and four letters a-p (a typed probe, echoed),
// 'y' and four (a mouse report, answered by the TUI), 'z' and sixteen (the
// load's wall clock in ns, at each frame). tmux's own sequences and the
// load's text never hold x, y or z. tmux draws what changed, and drops
// what a slow client has not been sent for one redraw: a marker can be
// lost (counted), never invented.

func TestMain(m *testing.M) {
	if spec := os.Getenv("LEM_TEST_LOADGEN"); spec != "" {
		os.Exit(loadgen(spec))
	}
	if spec := os.Getenv("LEM_TEST_COPYWATCH"); spec != "" {
		os.Exit(copyWatcher(spec))
	}
	os.Exit(m.Run())
}

func hexLetters(v uint64, n int) []byte {
	b := make([]byte, n)
	for i := n - 1; i >= 0; i-- {
		b[i] = 'a' + byte(v&15)
		v >>= 4
	}
	return b
}

func fromLetters(b []byte) (uint64, bool) {
	var v uint64
	for _, c := range b {
		if c < 'a' || c > 'p' {
			return 0, false
		}
		v = v<<4 | uint64(c-'a')
	}
	return v, true
}

// loadgen is the helper: "redraw:<bytes/s>:<hz>" draws frames of coloured,
// cursor-addressed text (bytes/s 0: back to back, flat out); "tui:..."
// does the same in raw mode with SGR mouse tracking on, and answers each
// mouse report and each typed probe at once, as a TUI under a drag does.
func loadgen(spec string) int {
	f := strings.Split(spec, ":")
	if len(f) != 3 {
		return 2
	}
	mode := f[0]
	rate, _ := strconv.Atoi(f[1])
	hz, _ := strconv.Atoi(f[2])
	var mu sync.Mutex
	write := func(b []byte) {
		mu.Lock()
		defer mu.Unlock()
		if _, err := os.Stdout.Write(b); err != nil {
			os.Exit(0)
		}
	}
	cols, rows, err := term.GetSize(int(os.Stdout.Fd()))
	if err != nil || cols < 20 || rows < 4 {
		cols, rows = 80, 11
	}
	write([]byte("\x1b[?1049h\x1b[2J"))
	if mode == "tui" {
		fd := int(os.Stdin.Fd())
		if _, err := term.MakeRaw(fd); err != nil {
			return 3
		}
		write([]byte("\x1b[?1002h\x1b[?1006h"))
		go func() {
			var buf []byte
			b := make([]byte, 4096)
			for {
				n, err := os.Stdin.Read(b)
				if err != nil {
					os.Exit(0)
				}
				buf = append(buf, b[:n]...)
				for {
					i := 0
					for i < len(buf) && buf[i] != 0x1b && buf[i] != 'x' {
						i++
					}
					buf = buf[i:]
					if len(buf) == 0 {
						break
					}
					if buf[0] == 'x' {
						if len(buf) < 5 {
							break
						}
						write(append([]byte("\x1b[2;30H\x1b[K"), buf[:5]...))
						buf = buf[5:]
						continue
					}
					// ESC [ < b ; x ; y M|m
					end := -1
					for j := 1; j < len(buf); j++ {
						if buf[j] == 'M' || buf[j] == 'm' {
							end = j
							break
						}
					}
					if end < 0 {
						if len(buf) > 64 {
							buf = buf[1:]
							continue
						}
						break
					}
					seq := string(buf[:end])
					buf = buf[end+1:]
					if !strings.HasPrefix(seq, "\x1b[<") {
						continue
					}
					p := strings.Split(seq[3:], ";")
					if len(p) != 3 {
						continue
					}
					x, _ := strconv.Atoi(p[1])
					y, _ := strconv.Atoi(p[2])
					// A selection's highlight, as a TUI draws one, and the
					// marker.
					resp := []byte("\x1b[2;1H\x1b[K\x1b[7m")
					for k := 0; k < 3; k++ {
						resp = append(resp, fmt.Sprintf("\x1b[%d;1H\x1b[7m%s\x1b[0m", 3+(y+k)%(rows-2), strings.Repeat("#", cols/2))...)
					}
					resp = append(resp, "\x1b[2;1H\x1b[0m\x1b[K"...)
					resp = append(resp, 'y')
					resp = append(resp, hexLetters(uint64((x-1)<<8|(y-1)), 4)...)
					write(resp)
				}
			}
		}()
	}
	const text = "0123456789ABCDEF #=-0123456789ABCDEF"
	budget := 16 << 10
	var tick *time.Ticker
	if rate > 0 && hz > 0 {
		budget = rate / hz
		tick = time.NewTicker(time.Second / time.Duration(hz))
	}
	row, shift := 0, 0
	for {
		fr := append([]byte("\x1b[1;1H\x1b[K\x1b[0mz"), hexLetters(uint64(time.Now().UnixNano()), 16)...)
		for len(fr) < budget {
			fr = append(fr, fmt.Sprintf("\x1b[%d;1H", 3+row%(rows-2))...)
			for c := 0; c < cols-8; c += 8 {
				fr = append(fr, fmt.Sprintf("\x1b[38;5;%dm", 16+(row*7+c+shift)%216)...)
				i := (c + shift) % 20
				fr = append(fr, text[i:i+8]...)
			}
			row++
		}
		shift++
		write(fr)
		if tick != nil {
			<-tick.C
		}
	}
}

// cpuTicks is a process's user+system time in clock ticks, from /proc.
func cpuTicks(pid int) (int64, string, bool) {
	b, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return 0, "", false
	}
	s := string(b)
	i, j := strings.IndexByte(s, '('), strings.LastIndexByte(s, ')')
	if i < 0 || j < i {
		return 0, "", false
	}
	comm := s[i+1 : j]
	f := strings.Fields(s[j+2:])
	if len(f) < 13 {
		return 0, "", false
	}
	u, _ := strconv.ParseInt(f[11], 10, 64)
	st, _ := strconv.ParseInt(f[12], 10, 64)
	return u + st, comm, true
}

// cpuSnap is CPU ticks by pid for tmux's processes and the helpers.
func cpuSnap() map[int][2]any {
	out := map[int][2]any{}
	ents, _ := os.ReadDir("/proc")
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == os.Getpid() {
			continue
		}
		if t, comm, ok := cpuTicks(pid); ok {
			out[pid] = [2]any{t, comm}
		}
	}
	return out
}

func selfCPU() time.Duration {
	var ru syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

type latResult struct {
	name        string
	mode        string
	probes      int
	lat         []time.Duration
	stamp       []time.Duration
	bytes       int64
	window      time.Duration
	engine      time.Duration // this process: the engine (and the harness's reader)
	server      time.Duration // the tmux server
	clients     time.Duration // tmux clients: the attach client, the watch's
	loadCPU     time.Duration
	floodTime   time.Duration
	controlSeen int
}

func pct(d []time.Duration, p float64) time.Duration {
	if len(d) == 0 {
		return -1
	}
	s := append([]time.Duration(nil), d...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	k := int(p * float64(len(s)-1))
	return s[k]
}

func ms(d time.Duration) string {
	if d < 0 {
		return "-"
	}
	return fmt.Sprintf("%.2f", float64(d)/float64(time.Millisecond))
}

type scenario struct {
	name  string
	load  string // the load pane's spec ("" none); split from the probe pane
	tui   string // the probe pane runs this TUI spec ("" a shell's cat)
	mouse bool   // probe with mouse reports (at 120 Hz) rather than keys (20 Hz)
	flood int    // bytes printed flat out, timed (no probes)
	watch bool   // no input at all: a viewer watching (measured from 5 s on)
}

// runScenario opens an attachment of a new terminal (copies on or off),
// starts the load, probes for d, and measures.
func runScenario(t *testing.T, e *env, sc scenario, mode string, d time.Duration) latResult {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	a := e.createTerminal(sc.name + " " + randomID()[:6])
	defer func() { _, _ = e.srv.Run("kill-session", "-t", "=lem-"+a) }()
	l := e.lease(trm(a), protocol.ActTerminalAttach)
	copies := mode == "on"
	s, err := e.m.openTerminalCopies(context.Background(), l, trm(a), provider.AttachControl, 80, 24, copies)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	waitClients(t, e, a, 1, 3*time.Second)
	want := 0
	if mode != "off" {
		want = 1
	}
	if flags, ok := map[string]string{"ext": "ignore-size,pause-after=1", "ext-nopause": "ignore-size", "ext-noout": "ignore-size,no-output"}[mode]; ok {
		// A control client of tmux's alone, its output to /dev/null: what
		// tmux spends on it, without the engine's reader.
		null, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer null.Close()
		inR, inW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(e.srv.Bin, "-N", "-u", "-S", e.srv.Sock, "-C", "attach-session", "-f", flags, "-t", "=lem-"+a)
		cmd.Env, cmd.Stdin, cmd.Stdout = e.srv.Env(), inR, null
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		_ = inR.Close()
		// Ended as the engine ends its own: by a kill, and its stdin
		// closed only once the server has let it go (tmux can abort on a
		// control client's stdin ending).
		defer func() {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.ControlClients(t, "lem-"+a) == 0 })
			_ = inW.Close()
		}()
	}
	waitWatch(t, e, a, want)

	res := latResult{name: sc.name, mode: mode}
	var mu sync.Mutex
	sent := map[uint64]time.Time{}
	var bytesIn int64
	var flood42 time.Time
	go func() {
		b := make([]byte, 64<<10)
		var carry []byte
		for {
			n, err := s.Read(b)
			now := time.Now()
			buf := append(carry, b[:n]...)
			carry = nil
			mu.Lock()
			bytesIn += int64(n)
			for i := 0; i < len(buf); i++ {
				c := buf[i]
				if c != 'x' && c != 'y' && c != 'z' {
					continue
				}
				need := 4
				if c == 'z' {
					need = 16
				}
				if len(buf)-i-1 < need {
					carry = append([]byte(nil), buf[i:]...)
					break
				}
				v, ok := fromLetters(buf[i+1 : i+1+need])
				if !ok {
					continue
				}
				if c == 'z' {
					res.stamp = append(res.stamp, now.Sub(time.Unix(0, int64(v))))
				} else if t0, ok := sent[v|uint64(c)<<32]; ok {
					res.lat = append(res.lat, now.Sub(t0))
					delete(sent, v|uint64(c)<<32)
				}
				i += need
			}
			if flood42.IsZero() && strings.Contains(string(buf), "flood-42") {
				flood42 = now
			}
			if len(carry) > 64 {
				carry = carry[len(carry)-64:]
			}
			mu.Unlock()
			if err != nil {
				return
			}
		}
	}()

	pa := "=lem-" + a + ":"
	if sc.load != "" {
		e.srv.Must(t, "split-window", "-d", "-t", pa, "env LEM_TEST_LOADGEN="+sc.load+" "+exe)
	}
	switch {
	case sc.tui != "":
		_, _ = s.Write([]byte("exec env LEM_TEST_LOADGEN=" + sc.tui + " " + exe + "\r"))
	case sc.flood == 0:
		_, _ = s.Write([]byte("exec cat >/dev/null\r"))
	}
	time.Sleep(time.Second)
	if sc.watch {
		time.Sleep(4 * time.Second) // past the copy watch's window
	}
	mu.Lock()
	res.stamp = nil
	bytesIn = 0
	mu.Unlock()

	if pr := os.Getenv("LEM_LATENCY_PROFILE"); pr != "" && strings.Contains(sc.name+" "+mode, pr) {
		f, err := os.Create("/tmp/cpu.out")
		if err != nil {
			t.Fatal(err)
		}
		if err := pprof.StartCPUProfile(f); err != nil {
			t.Fatal(err)
		}
		defer func() { pprof.StopCPUProfile(); _ = f.Close() }()
	}
	p0, s0, t0 := cpuSnap(), selfCPU(), time.Now()
	if sc.flood > 0 {
		_, _ = s.Write([]byte(`yes 0123456789012345678901234567890123456789012345678901234567890123456789 | head -c ` +
			strconv.Itoa(sc.flood) + `; echo flood-$((40+2))` + "\r"))
		if !tmuxtest.Eventually(120*time.Second, func() bool { mu.Lock(); defer mu.Unlock(); return !flood42.IsZero() }) {
			t.Fatal("the flood did not finish")
		}
		mu.Lock()
		res.floodTime = flood42.Sub(t0)
		mu.Unlock()
	} else if sc.watch {
		time.Sleep(d)
	} else {
		every := 50 * time.Millisecond
		if sc.mouse {
			every = time.Second / 120
			_, _ = s.Write([]byte("\x1b[<0;1;1M"))
		}
		// Probes at random intervals (0.5 to 1.5 of every), so they do
		// not lock to the load's frames.
		rng := mrand.New(mrand.NewPCG(1, 2))
		next := time.Now()
		k := 0
		for end := time.Now().Add(d); time.Now().Before(end); k++ {
			next = next.Add(time.Duration(float64(every) * (0.5 + rng.Float64())))
			time.Sleep(time.Until(next))
			var msg []byte
			var key uint64
			if sc.mouse {
				x, y := 1+k%80, 1+(k/80)%24
				msg = []byte(fmt.Sprintf("\x1b[<32;%d;%dM", x, y))
				key = uint64((x-1)<<8|(y-1)) | uint64('y')<<32
			} else {
				code := uint64(k % 65536)
				msg = append([]byte{'x'}, hexLetters(code, 4)...)
				if sc.tui == "" && k%12 == 11 {
					msg = append([]byte{0x15}, msg...) // ^U first: the line stays short
				}
				key = code | uint64('x')<<32
			}
			mu.Lock()
			sent[key] = time.Now()
			mu.Unlock()
			if _, err := s.Write(msg); err != nil {
				t.Fatal(err)
			}
		}
		res.probes = k
		time.Sleep(500 * time.Millisecond) // the last answers
	}
	el := time.Since(t0)
	s1, p1 := selfCPU(), cpuSnap()
	tick := func(n int64) time.Duration { return time.Duration(n) * 10 * time.Millisecond }
	for pid, v1 := range p1 {
		v0, ok := p0[pid]
		if !ok {
			continue
		}
		dt := tick(v1[0].(int64) - v0[0].(int64))
		switch comm := v1[1].(string); {
		case comm == "tmux: server":
			if pid == e.srv.PID() {
				res.server += dt
			}
		case strings.HasPrefix(comm, "tmux"):
			res.clients += dt
		case comm == filepath.Base(exe) || strings.HasPrefix(filepath.Base(exe), comm):
			res.loadCPU += dt
		}
	}
	mu.Lock()
	res.bytes = bytesIn
	mu.Unlock()
	res.window = el
	res.engine = s1 - s0
	res.controlSeen = e.srv.ControlClients(t, "lem-"+a)
	return res
}

func (r latResult) row() string {
	share := func(d time.Duration) string { return fmt.Sprintf("%.1f%%", 100*float64(d)/float64(r.window)) }
	onoff := r.mode
	if r.floodTime > 0 {
		return fmt.Sprintf("| %-26s | %-11s | flood %v | | | | | %s | %s | %s | %.1f MB/s |", r.name, onoff,
			r.floodTime.Round(time.Millisecond), share(r.engine), share(r.server), share(r.clients), float64(r.bytes)/r.window.Seconds()/1e6)
	}
	return fmt.Sprintf("| %-26s | %-11s | %s / %s / %s / %s | %d/%d | %s / %s | %s | %s | %s | %s | %.2f MB/s |", r.name, onoff,
		ms(pct(r.lat, .5)), ms(pct(r.lat, .95)), ms(pct(r.lat, .99)), ms(pct(r.lat, 1)),
		r.probes-len(r.lat), r.probes, ms(pct(r.stamp, .5)), ms(pct(r.stamp, .99)),
		share(r.engine), share(r.server), share(r.clients), share(r.loadCPU), float64(r.bytes)/r.window.Seconds()/1e6)
}

// TestTerminalLatencyReport measures an attachment's input-to-output
// latency and the processes' CPU with the program-copy watch on and off
// (LEM_LATENCY=1; LEM_LATENCY_ROUNDS, default 2; LEM_LATENCY_ONLY, a
// scenario name's substring).
func TestTerminalLatencyReport(t *testing.T) {
	if os.Getenv("LEM_LATENCY") == "" {
		t.Skip("LEM_LATENCY not set")
	}
	rounds, _ := strconv.Atoi(os.Getenv("LEM_LATENCY_ROUNDS"))
	if rounds <= 0 {
		rounds = 2
	}
	only := os.Getenv("LEM_LATENCY_ONLY")
	modes := strings.Fields(os.Getenv("LEM_LATENCY_MODES"))
	if len(modes) == 0 {
		modes = []string{"off", "on"}
	}
	e := newEnv(t)
	if os.Getenv("LEM_LATENCY_TMUXLOG") != "" {
		// tmux toggles its server log on SIGUSR2 (in its cwd, our Home).
		_ = syscall.Kill(e.srv.PID(), syscall.SIGUSR2)
	}
	d := 6 * time.Second
	if n, _ := strconv.Atoi(os.Getenv("LEM_LATENCY_SECONDS")); n > 0 {
		d = time.Duration(n) * time.Second
	}
	scs := []scenario{
		{name: "keys, idle"},
		{name: "watch, pane at 500 KB/s", load: "redraw:500000:60", watch: true},
		{name: "watch, pane at 1 MB/s", load: "redraw:1000000:60", watch: true},
		{name: "watch, pane flat out", load: "redraw:0:0", watch: true},
		{name: "keys, pane at 100 KB/s", load: "redraw:100000:60"},
		{name: "keys, pane at 250 KB/s", load: "redraw:250000:60"},
		{name: "keys, pane at 500 KB/s", load: "redraw:500000:60"},
		{name: "keys, pane at 1 MB/s", load: "redraw:1000000:60"},
		{name: "keys, pane flat out", load: "redraw:0:0"},
		{name: "drag, TUI 120 Hz small", tui: "tui:50000:120", mouse: true},
		{name: "drag, TUI 120 Hz 500 KB/s", tui: "tui:500000:120", mouse: true},
		{name: "keys, TUI 500 KB/s", tui: "tui:500000:120"},
		{name: "flood 50 MB", flood: 50 << 20},
	}
	var rows []string
	for _, sc := range scs {
		if only != "" && !slices.ContainsFunc(strings.Split(only, "|"), func(o string) bool { return strings.Contains(sc.name, o) }) {
			continue
		}
		for r := 0; r < rounds; r++ {
			for _, mode := range modes {
				res := runScenario(t, e, sc, mode, d)
				t.Log(res.row())
				rows = append(rows, res.row())
				if _, err := e.srv.Run("display-message", "-p", "x"); err != nil {
					if logs, _ := filepath.Glob(filepath.Join(e.srv.Home, "tmux-server-*.log")); len(logs) > 0 {
						b, _ := os.ReadFile(logs[0])
						var keep []string
						for _, l := range strings.Split(string(b), "\n") {
							if strings.Contains(l, "control") || strings.Contains(l, "pane_buffer") || strings.Contains(l, "fatal") ||
								strings.Contains(l, "client") || strings.Contains(l, " has ") {
								keep = append(keep, l)
							}
						}
						t.Logf("tmux log tail:\n%s", strings.Join(keep[max(0, len(keep)-120):], "\n"))
					}
					t.Fatalf("the tmux server is gone after %s %s: %v", sc.name, mode, err)
				}
			}
		}
	}
	t.Log("\n| scenario | copy | latency ms p50 / p95 / p99 / max | lost/probes | output delay ms p50 / p99 | engine CPU | tmux server CPU | tmux clients CPU | load CPU | to client |\n|---|---|---|---|---|---|---|---|---|---|\n" +
		strings.Join(rows, "\n"))
}
