// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"errors"
	"flag"
	"fmt"
	"math/rand/v2"
	"os"
	"regexp"
	"runtime"
	"runtime/debug"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"
)

var screenMem = flag.Bool("screenmem", false, "account for the process's memory with many terminals (TestMemoryAccount)")

// procStatus is one figure of /proc/self/status, in bytes.
func procStatus(t testing.TB, name string) uint64 {
	t.Helper()
	b, err := os.ReadFile("/proc/self/status")
	if err != nil {
		t.Skipf("no account of the process's memory here: %v", err)
	}
	m := regexp.MustCompile(name + `:\s+(\d+) kB`).FindSubmatch(b)
	if m == nil {
		t.Fatalf("no %s in %s", name, b)
	}
	kb, _ := strconv.ParseUint(string(m[1]), 10, 64)
	return kb << 10
}

// logLines is n lines of the kinds a build, a listing and a compiler print.
func logLines(n int) []byte {
	var b bytes.Buffer
	for i := range n {
		switch i % 4 {
		case 0:
			fmt.Fprintf(&b, "\x1b[32mok\x1b[0m  \tgithub.com/example/project/internal/pkg%04d\t%d.%03ds\r\n", i%10000, i%7, i%1000)
		case 1:
			fmt.Fprintf(&b, "-rw-r--r-- 1 user group %8d Jan %2d 12:%02d \x1b[1;34mfile-%06d.txt\x1b[0m\r\n", i*37%1000000, i%28+1, i%60, i)
		case 2:
			fmt.Fprintf(&b, "%06d  the quick brown fox jumps over the lazy dog, again and again and again\r\n", i)
		default:
			fmt.Fprintf(&b, "\x1b[33mwarning\x1b[0m: line %06d: unused variable \x1b[1m`value_%d`\x1b[0m in function main\r\n", i, i%100)
		}
	}
	return b.Bytes()
}

// account is what the process holds and what the pool says it holds.
type account struct {
	pool      uint64 // the pool's count
	instances uint64 // every instance's memory as the module sees it
	reserved  uint64 // and with the room ahead of it
	rows      int    // rows of scrollback, all terminals together
	rss, anon uint64
	peak      uint64
	ms        runtime.MemStats
}

func take(t testing.TB, p *Pool, all []*Screen) (a account) {
	t.Helper()
	a.pool = p.Memory()
	for _, s := range all {
		s.mu.Lock()
		if s.m != nil {
			a.instances += uint64(s.m.mod.Memory().Size())
			a.reserved += s.m.memBytes()
			a.rows += s.t.scrollbackRows()
		}
		s.mu.Unlock()
	}
	a.rss, a.anon, a.peak = procStatus(t, "VmRSS"), procStatus(t, "RssAnon"), procStatus(t, "VmHWM")
	runtime.ReadMemStats(&a.ms)
	return a
}

func mib(n uint64) string { return fmt.Sprintf("%7.1f", float64(n)/(1<<20)) }

func (a account) row(what string) string {
	return fmt.Sprintf("%-34s pool %s  instances %s (+room %s)  rows %7d | RSS %s (anon %s, peak %s) | Go: Sys %s HeapAlloc %s HeapInuse %s HeapIdle %s HeapReleased %s Stack %s other %s | not Go's %s",
		what, mib(a.pool), mib(a.instances), mib(a.reserved), a.rows, mib(a.rss), mib(a.anon), mib(a.peak),
		mib(a.ms.Sys), mib(a.ms.HeapAlloc), mib(a.ms.HeapInuse), mib(a.ms.HeapIdle), mib(a.ms.HeapReleased), mib(a.ms.StackSys),
		mib(a.ms.Sys-a.ms.HeapSys-a.ms.StackSys), mib(a.rss-min(a.rss, a.ms.Sys-a.ms.HeapReleased)))
}

// settled is the account after the collector has run and given back what it can.
func settled(t testing.TB, p *Pool, all []*Screen) account {
	runtime.GC()
	debug.FreeOSMemory()
	return take(t, p, all)
}

// floodAll writes lines to every terminal at once, a read at a time, as a
// holder's terminals are written to.
func floodAll(all []*Screen, lines []byte) {
	var wg sync.WaitGroup
	for _, s := range all {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for b := lines; len(b) > 0; {
				n := min(len(b), readSize)
				s.Write(b[:n])
				s.Effects()
				b = b[n:]
			}
		}()
	}
	wg.Wait()
}

// Where the memory of a process with many terminals is: what the pool
// counts, what the instances hold, what the Go runtime has from the system
// and what the system says is resident, with the terminals idle and after
// each has printed 10,000 lines. The figures are for reading; nothing is
// held to them here.
//
//	scripts/go-test.sh -v -run '^TestMemoryAccount$' ./internal/engine/resources/screen -screenmem
func TestMemoryAccount(t *testing.T) {
	if !*screenMem {
		t.Skip("asked for with -screenmem")
	}
	const terminals, lines = 50, 10000
	p := NewPool(Limits{Terminal: 16 << 20, Machine: 512 << 20})
	defer p.Close()
	t.Log(settled(t, p, nil).row("no pool"))
	first, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	all := []*Screen{first}
	one := settled(t, p, all)
	t.Log(one.row("the module and 1 idle terminal"))
	for len(all) < terminals {
		s, err := p.New(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, s)
	}
	t.Log(take(t, p, all).row(fmt.Sprintf("%d idle terminals", terminals)))
	idle := settled(t, p, all)
	t.Log(idle.row("the same, collected"))
	t.Logf("an idle terminal: %.0f KiB resident, %.0f KiB by the pool's count", float64(idle.rss-one.rss)/(terminals-1)/1024, float64(idle.pool-one.pool)/(terminals-1)/1024)

	text := logLines(lines)
	floodAll(all[:1], text)
	single := settled(t, p, all)
	t.Log(single.row(fmt.Sprintf("1 of them printed %d lines", lines)))
	t.Logf("%d lines (%d KiB of output) in one terminal: %.1f MiB of instance, %.0f bytes a row kept", lines, len(text)>>10,
		float64(single.instances-idle.instances)/(1<<20), float64(single.instances-idle.instances)/float64(max(single.rows, 1)))

	floodAll(all, text)
	after := take(t, p, all)
	t.Log(after.row(fmt.Sprintf("all %d printed %d lines", terminals, lines)))
	t.Log(settled(t, p, all).row("the same, collected"))

	floodAll(all, text)
	floodAll(all, text)
	t.Log(take(t, p, all).row("and twice more"))
	t.Log(settled(t, p, all).row("the same, collected"))
	for _, s := range all {
		s.Close()
	}
	t.Log(settled(t, p, nil).row("all closed"))
}

// What a process with a pool may hold beyond the machine's limit: the
// compiled module and the runtime, some twenty megabytes; and what passes
// through the collector's memory while terminals are cut or drawn, a copy
// of a terminal each, which the collector gives back in its own time.
const processAllowance = 128 << 20

// The planted attack: fifty terminals at the accepted limits, each printing
// twice what a terminal may keep, all at once. The control: the process,
// and not the pool's count alone, stays within the machine's limit and a
// fixed allowance at every moment of it, and closing the terminals gives
// the memory back to the system without a collection. With the instances'
// memory in the collector's hands the process held three times the limit
// while the pool counted less than it.
func TestProcessStaysWithinTheMachinesLimit(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes over a gigabyte")
	}
	const terminals, lines = 50, 30000
	lim := Limits{Terminal: 16 << 20, Machine: 512 << 20}
	text := logLines(lines)
	// What earlier tests left with the collector is not this pool's.
	runtime.GC()
	debug.FreeOSMemory()
	before := procStatus(t, "VmRSS")
	p := NewPool(lim)
	defer p.Close()
	var all []*Screen
	for range terminals {
		s, err := p.New(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, s)
	}
	var peak, counted atomic.Uint64
	stop, sampled := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(sampled)
		for {
			if rss := procStatus(t, "VmRSS"); rss > peak.Load() {
				peak.Store(rss)
				counted.Store(p.Memory())
			}
			select {
			case <-stop:
				return
			case <-time.After(2 * time.Millisecond):
			}
		}
	}()
	floodAll(all, text)
	close(stop)
	<-sampled
	rows := take(t, p, all).rows
	t.Logf("%d terminals, %d lines each: the process held %.1f MiB at most (%.1f MiB before the pool), the pool counted %.1f MiB then; %d rows kept",
		terminals, lines, float64(peak.Load())/(1<<20), float64(before)/(1<<20), float64(counted.Load())/(1<<20), rows)
	if most := lim.Machine + processAllowance; peak.Load() > most {
		t.Errorf("the process held %d bytes, over the machine's limit of %d and the allowance of %d", peak.Load(), lim.Machine, uint64(processAllowance))
	}
	if rows < terminals*5000 {
		t.Errorf("%d rows of scrollback are kept by %d terminals: the limit was kept by keeping less than it has room for", rows, terminals)
	}
	for i, s := range all {
		if n := s.Faults(); n != 0 {
			t.Errorf("terminal %d: the library failed %d times", i, n)
		}
		s.Close()
	}
	if after := procStatus(t, "VmRSS"); after > before+processAllowance {
		t.Errorf("with every terminal closed the process still holds %d bytes; it held %d before any", after, before)
	}
}

// Growing an instance's memory moves nothing and copies nothing; what is
// newly opened is zero; nothing past an instance's limit is ever opened;
// and what is given back is given back once.
func TestInstanceMemoryGrowsInPlace(t *testing.T) {
	if !mapped {
		t.Skip("instances' memory is the collector's on this system")
	}
	p := newPool(Limits{}, nil)
	l := &linear{p: p, max: 4 * pageSize}
	a := l.Reallocate(pageSize)
	if len(a) != pageSize || p.Memory() != pageSize {
		t.Fatalf("a page asked for: %d bytes, %d counted", len(a), p.Memory())
	}
	for i := range a {
		a[i] = 0xa5
	}
	b := l.Reallocate(3 * pageSize)
	if len(b) != 3*pageSize || cap(b) != len(b) || unsafe.SliceData(b) != unsafe.SliceData(a) {
		t.Fatalf("grown to three pages: %d bytes at %p, was at %p", len(b), unsafe.SliceData(b), unsafe.SliceData(a))
	}
	if b[pageSize-1] != 0xa5 || bytes.ContainsFunc(b[pageSize:], func(r rune) bool { return r != 0 }) {
		t.Error("after growing, the first page is not what was written or the new pages are not zero")
	}
	if p.Memory() != 3*pageSize {
		t.Errorf("three pages are held and %d bytes counted", p.Memory())
	}
	if c := l.Reallocate(5 * pageSize); c != nil {
		t.Errorf("an instance with a limit of four pages was given %d bytes", len(c))
	}
	l.release()
	if p.Memory() != 0 || l.Reallocate(pageSize) != nil {
		t.Errorf("after its release an instance has %d bytes counted, or was given memory again", p.Memory())
	}
	l.release()
	l.Free()
	if got := p.held.Load(); got != 0 {
		t.Errorf("given back twice: the pool's count is %d", got)
	}
}

// The planted fault: the system has no memory to map for an instance. The
// control: the terminal is refused as one the machine has no room for,
// nothing is left counted or open, and the next is made as ever.
func TestNoMappingIsNoRoom(t *testing.T) {
	if !mapped {
		t.Skip("instances' memory is the collector's on this system")
	}
	p := livePool(t, Limits{})
	eng, err := p.engine()
	if err != nil {
		t.Fatal(err)
	}
	eng.starved = true
	if s, err := p.New(80, 24); !errors.Is(err, ErrFull) {
		t.Fatalf("a terminal with no memory to map: %v", err)
	} else if s != nil {
		s.Close()
	}
	if n := instances(p); n != 0 || p.Memory() != 0 {
		t.Errorf("%d instances are open and %d bytes counted after the refusal", n, p.Memory())
	}
	eng.starved = false
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
}

// An instance's reservation is address space and no more: the system is
// promised nothing for it until the instance grows into it. Otherwise a
// machine that keeps strict accounts would refuse terminals long before the
// machine's limit, each being charged its whole limit from the start.
func TestReservationPromisesNothing(t *testing.T) {
	if !mapped {
		t.Skip("instances' memory is the collector's on this system")
	}
	committed := func() uint64 {
		b, err := os.ReadFile("/proc/meminfo")
		if err != nil {
			t.Skipf("no account of what the system has promised: %v", err)
		}
		m := regexp.MustCompile(`Committed_AS:\s+(\d+) kB`).FindSubmatch(b)
		if m == nil {
			t.Skip("no Committed_AS in /proc/meminfo")
		}
		kb, _ := strconv.ParseUint(string(m[1]), 10, 64)
		return kb << 10
	}
	// As many reservations as 64 GiB of terminals at their limit: far more
	// than anything else on the machine asks for in the same moment.
	const each, n = 15 << 20, 64 << 30 / (15 << 20)
	before := committed()
	var all [][]byte
	defer func() {
		for _, b := range all {
			unreserve(b)
		}
	}()
	for range n {
		b, err := reserve(each)
		if err != nil {
			t.Fatalf("reservation %d of %d: %v", len(all)+1, n, err)
		}
		all = append(all, b)
	}
	if err := commit(all[0], 0, pageSize); err != nil {
		t.Fatal(err)
	}
	all[0][pageSize-1] = 1
	if after := committed(); after > before+n*each/2 {
		t.Errorf("%d reservations of %d bytes: the system's promises rose by %d bytes", n, each, after-before)
	}
}

// The planted fault: a terminal is closed, and its pool with it, while it
// is being written to, drawn and resized. Its memory is unmapped at the
// close, and a slice over it read afterwards would end the process. The
// control: nothing reads one, time after time; every instance is closed and
// nothing is left counted.
func TestCloseInTheMiddleOfUse(t *testing.T) {
	pools, rounds := 6, 30
	if testing.Short() {
		pools, rounds = 2, 8
	} else if raceBuild {
		pools, rounds = 3, 20
	}
	text := logLines(400)
	for range pools {
		p := NewPool(Limits{Terminal: 4 << 20, Machine: 24 << 20})
		for round := range rounds {
			last := round == rounds-1
			var all []*Screen
			for range 4 {
				s, err := p.New(80, 24)
				if err != nil {
					t.Fatal(err)
				}
				all = append(all, s)
			}
			var wg sync.WaitGroup
			stop := make(chan struct{})
			busy := func(fn func(s *Screen, i int)) {
				for _, s := range all {
					wg.Add(1)
					go func() {
						defer wg.Done()
						for i := 0; ; i++ {
							select {
							case <-stop:
								return
							default:
								fn(s, i)
							}
						}
					}()
				}
			}
			busy(func(s *Screen, i int) {
				if i%7 == 0 {
					s.Write([]byte("\x1b[?1049h"))
				}
				s.Write(text)
				s.Effects()
			})
			busy(func(s *Screen, _ int) { s.Snapshot() })
			busy(func(s *Screen, i int) { s.Resize(uint16(40+i%80), uint16(10+i%30)) })
			// And terminals being made as the others, or the pool, close.
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-stop:
						return
					default:
						if s, err := p.New(80, 24); err == nil {
							s.Write(text)
							s.Close()
						}
					}
				}
			}()
			time.Sleep(time.Duration(rand.IntN(3000)) * time.Microsecond)
			if last {
				all[0].Close()
				p.Close()
			} else {
				for _, s := range all {
					s.Close()
				}
			}
			time.Sleep(time.Duration(rand.IntN(500)) * time.Microsecond)
			close(stop)
			wg.Wait()
			if n, m := instances(p), p.held.Load(); n != 0 || m != 0 {
				t.Fatalf("%d instances are open and %d bytes counted after every terminal was closed", n, m)
			}
		}
	}
}

// A machine that is closed gives no view of its memory and takes no call:
// the memory is gone, and the terminal that asked ends instead of reading
// what is there now.
func TestClosedMachineIsNotRead(t *testing.T) {
	p := livePool(t, Limits{})
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	m, tm := s.m, s.t
	m.close()
	m.close()
	for what, fn := range map[string]func(){
		"a view": func() { m.view(tm.tmp, 4) },
		"a call": func() { tm.cursor() },
	} {
		func() {
			defer func() {
				if r := recover(); r != used {
					t.Errorf("%s of a closed machine: %v", what, r)
				}
			}()
			fn()
		}()
	}
	if out, _ := s.Write([]byte("more")); out != nil || !errors.Is(s.Fault(), ErrEnded) {
		t.Errorf("a terminal whose machine was closed under it handed on %q; its fault is %v", out, s.Fault())
	}
}
