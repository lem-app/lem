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
	"runtime/metrics"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unsafe"
	"weak"
)

var screenMem = flag.Bool("screenmem", false, "account for the process's memory with many terminals (TestMemoryAccount)")

// procStatus is one figure of /proc/self/status, in bytes. It is for the
// test's own goroutine: it skips or fails the test.
func procStatus(t testing.TB, name string) uint64 {
	t.Helper()
	n, err := procFigure(name)
	if errors.Is(err, os.ErrNotExist) {
		t.Skipf("no account of the process's memory here: %v", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// procFigure is procStatus for any goroutine.
func procFigure(name string) (uint64, error) {
	b, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return 0, err
	}
	m := regexp.MustCompile(name + `:\s+(\d+) kB`).FindSubmatch(b)
	if m == nil {
		return 0, fmt.Errorf("no %s in /proc/self/status", name)
	}
	kb, _ := strconv.ParseUint(string(m[1]), 10, 64)
	return kb << 10, nil
}

// watchPeak begins a watch of the most the process holds resident, and
// stop ends it and gives that. The system keeps the figure itself where the
// process may set it back to what it holds now (exact says so); elsewhere
// the figure is read every two milliseconds, and a peak between two
// readings is missed.
func watchPeak(t testing.TB) (stop func() (peak uint64, exact bool)) {
	t.Helper()
	procStatus(t, "VmRSS")
	// 5 sets the peak back to what is resident now.
	if os.WriteFile("/proc/self/clear_refs", []byte("5"), 0) == nil {
		return func() (uint64, bool) { return procStatus(t, "VmHWM"), true }
	}
	var peak atomic.Uint64
	end, ended := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(ended)
		for {
			if rss, err := procFigure("VmRSS"); err == nil && rss > peak.Load() {
				peak.Store(rss)
			}
			select {
			case <-end:
				return
			case <-time.After(2 * time.Millisecond):
			}
		}
	}()
	return func() (uint64, bool) { close(end); <-ended; return peak.Load(), false }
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

// What a process with a pool may hold beyond the machine's limit and what
// it held before the pool: the compiled module and the runtime, some twenty
// megabytes; and what passes through the collector's memory while terminals
// are cut or drawn, a few copies at once, which the collector gives back in
// its own time.
const processAllowance = 128 << 20

// The planted attack: fifty terminals at the accepted limits, each printing
// more than the machine's limit has room to keep of it, all at once. The
// control: the process, and not the pool's count alone, grows by no more
// than the machine's limit and a fixed allowance at any moment of it, and
// closing the terminals gives the instances' memory back to the system
// without a collection, and the rest once the collector has run. With the
// instances' memory in the collector's hands the process held three times
// the limit while the pool counted less than it.
func TestProcessStaysWithinTheMachinesLimit(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("floods fifty terminals")
	}
	const terminals, lines = 50, 30000
	lim := Limits{Terminal: 16 << 20, Machine: 512 << 20}
	text := logLines(lines)
	// What earlier tests left with the collector is given back first, and
	// what the process still holds then is not this pool's: the bounds are
	// on what it holds more than that.
	runtime.GC()
	debug.FreeOSMemory()
	before, outside := procStatus(t, "VmRSS"), outsideCollector(t)
	stop := watchPeak(t)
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
	floodAll(all, text)
	peak, exact := stop()
	grew := peak - min(before, peak)
	rows := take(t, p, all).rows
	t.Logf("%d terminals, %d lines each: the process held %.1f MiB at most (the system's own figure: %v), %.1f MiB more than the %.1f MiB before the pool; the pool counts %.1f MiB; %d rows kept",
		terminals, lines, float64(peak)/(1<<20), exact, float64(grew)/(1<<20), float64(before)/(1<<20), float64(p.Memory())/(1<<20), rows)
	if grew > lim.Machine+processAllowance {
		t.Errorf("the process held %d bytes more than before the pool, over the machine's limit of %d and the allowance of %d", grew, lim.Machine, uint64(processAllowance))
	}
	if rows < terminals*5000 {
		t.Errorf("%d rows of scrollback are kept by %d terminals: the limit was kept by keeping less than it has room for", rows, terminals)
	}
	for i, s := range all {
		if n := s.Faults(); n != 0 {
			t.Errorf("terminal %d: the library failed %d times: %v", i, n, s.Fault())
		}
		s.Close()
	}
	// Without a collection, what the collector does not hold goes back: the instances'
	// mappings. What the collector holds of the flood (snapshots, garbage, idle heap) it
	// gives back in its own time, sooner or later with the load and what earlier tests
	// left it, and is not the pool's.
	if after := outsideCollector(t); after > outside+processAllowance {
		t.Errorf("with every terminal closed the process still holds %d bytes the Go runtime does not; it held %d before any", after, outside)
	}
	// And once the collector has run, the process as a whole is back.
	runtime.GC()
	debug.FreeOSMemory()
	if after := procStatus(t, "VmRSS"); after > before+processAllowance {
		t.Errorf("with every terminal closed and a collection the process still holds %d bytes; it held %d before any", after, before)
	}
}

// outsideCollector is what the process holds resident beyond what the Go runtime has from the
// system and has not given back: memory the collector does not manage. The runtime's figure
// is read first, so that what it gives back meanwhile is not counted outside it.
func outsideCollector(t testing.TB) uint64 {
	t.Helper()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	rss := procStatus(t, "VmRSS")
	return rss - min(rss, ms.Sys-ms.HeapReleased)
}

// unaccounted is what the pool counts beyond what its screens hold: nothing,
// unless something taken of the limit was never given back.
func unaccounted(p *Pool, all []*Screen) int64 {
	n := p.held.Load()
	for _, s := range all {
		s.mu.Lock()
		if !s.closed {
			n -= besideMax
		}
		if s.m != nil {
			n -= int64(s.m.memBytes())
		}
		s.mu.Unlock()
	}
	return n
}

// The planted fault: the library, or this package, fails in a cut after the
// room for the smaller instance was taken and before that instance has it.
// The control: the room goes back. Without it each such failure left a
// terminal's worth counted for as long as the process lived, and after
// enough of them no terminal could be made.
func TestFailedCutGivesItsRoomBack(t *testing.T) {
	for _, library := range []bool{true, false} {
		p := livePool(t, Limits{Terminal: 16 << 20, Machine: 128 << 20})
		text := logLines(10000)
		for round := range 6 {
			s, err := p.New(80, 24)
			if err != nil {
				t.Fatalf("round %d: %v", round, err)
			}
			s.Write(text)
			hits := p.FailAt("cut", 1, library)
			s.mu.Lock()
			p.shrunk(s, nil)
			if hits() != 1 {
				t.Fatalf("round %d: the cut did not come to the planted fault", round)
			}
			if n := unaccounted(p, []*Screen{s}); n != 0 {
				t.Fatalf("library %v, round %d: %d bytes are counted that no screen holds", library, round, n)
			}
			s.Close()
			if n := p.held.Load(); n != 0 {
				t.Fatalf("library %v, round %d: %d bytes are counted with every terminal closed", library, round, n)
			}
		}
	}
}

// The planted fault: room is looked for while the pool has none for a
// single copy, as when other cuts hold it for theirs. The control: a
// terminal whose cut was refused for room is as cuttable as before, and is
// cut once there is room. Marked as having nothing more to give, every idle
// terminal stayed so until it next printed, and the pool sat at its limit.
func TestCutRefusedForRoomIsTriedAgain(t *testing.T) {
	lim := Limits{Terminal: 16 << 20, Machine: 64 << 20}
	p := livePool(t, lim)
	text := logLines(10000)
	var all []*Screen
	rows := 0
	for range 3 {
		s, err := p.New(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		s.Write(text)
		all = append(all, s)
		rows += s.t.scrollbackRows()
	}
	// What cuts in flight would hold: all there is.
	held := lim.Machine - p.Memory()
	if !p.take(held) {
		t.Fatal("the rest of the pool could not be taken")
	}
	p.fit(nil, 0)
	after := 0
	for i, s := range all {
		if s.spent {
			t.Errorf("terminal %d was refused a cut for room and is marked as having no more to give", i)
		}
		after += s.t.scrollbackRows()
	}
	if after != rows {
		t.Errorf("%d rows of %d are left after cuts that had no room", after, rows)
	}
	p.give(held)
	was := p.Memory()
	p.fit(nil, lim.Machine)
	after = 0
	for _, s := range all {
		after += s.t.scrollbackRows()
	}
	if p.Memory() >= was || after >= rows {
		t.Errorf("with room again nothing was cut: %d bytes counted of %d, %d rows of %d", p.Memory(), was, after, rows)
	}
	if n := unaccounted(p, all); n != 0 {
		t.Errorf("%d bytes are counted that no screen holds", n)
	}
}

// The planted fault: a cut asks for its room before its turn to copy, and
// holds it for as long as others copy, while terminals that grow are refused.
// The control: in a pool with no room left a cut still comes for its turn,
// and is refused the room only then; with room, the terminal is cut.
func TestCutWaitingForItsTurnHoldsNoRoom(t *testing.T) {
	lim := Limits{Terminal: 16 << 20, Machine: 64 << 20}
	p := livePool(t, lim)
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	s.Write(logLines(10000))
	was := p.Memory()
	// With no buffer a turn is had only from this test, which so knows that
	// the cut has come for it.
	p.copying = make(chan struct{})
	cutInTurn := func() bool {
		t.Helper()
		cut := make(chan bool, 1)
		go func() {
			s.mu.Lock()
			cut <- p.shrunk(s, nil)
		}()
		select {
		case <-p.copying:
		case <-cut:
			t.Fatal("the cut ended without coming for its turn: it asked for room first")
		}
		p.copying <- struct{}{}
		return <-cut
	}
	held := lim.Machine - was
	if !p.take(held) {
		t.Fatal("the rest of the pool could not be taken")
	}
	if cutInTurn() {
		t.Error("the terminal was cut with no room for its copy")
	}
	p.give(held)
	if !cutInTurn() || p.Memory() >= was {
		t.Errorf("with a turn free the terminal was not cut: %d bytes counted, %d before", p.Memory(), was)
	}
	if n := unaccounted(p, []*Screen{s}); n != 0 {
		t.Errorf("%d bytes are counted that no screen holds", n)
	}
}

// fullOfText is a terminal with all the scrollback it may have.
func fullOfText(t *testing.T, p *Pool) *Screen {
	t.Helper()
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	s.Write(logLines(40000))
	return s
}

// leave takes of the pool what is left of it, but for free bytes under most.
func leave(t *testing.T, p *Pool, most, free uint64) {
	t.Helper()
	if !p.take(most - free - p.Memory()) {
		t.Fatal("the rest of the pool could not be taken")
	}
}

// busy takes s's lock, which free gives back, once.
func busy(t *testing.T, s *Screen) (free func()) {
	s.mu.Lock()
	free = sync.OnceFunc(s.mu.Unlock)
	t.Cleanup(free)
	return free
}

// whenBusy has the pool do the first of these the first time it comes to wait
// for terminals that are busy, before it waits, the second the second time,
// and so on.
func whenBusy(p *Pool, do ...func()) (waited func() bool) {
	var n atomic.Int64
	p.plantNow(func(at string, _ *term) {
		if at != "busy" {
			return
		}
		if i := int(n.Add(1)) - 1; i < len(do) {
			do[i]()
		}
	})
	return func() bool { return n.Load() > 0 }
}

// opened is a new terminal's error, or the test's end when it is not there
// in half a minute.
func opened(t *testing.T, p *Pool) error {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		_, err := p.New(80, 24)
		done <- err
	}()
	select {
	case err := <-done:
		return err
	case <-time.After(30 * time.Second):
		t.Fatal("the new terminal still waits")
		return nil
	}
}

// takeTurns takes every turn to copy, until give, which gives them back once.
func takeTurns(t *testing.T, p *Pool) (give func()) {
	for range copyTurns {
		p.copying <- struct{}{}
	}
	give = sync.OnceFunc(func() {
		for range copyTurns {
			<-p.copying
		}
	})
	t.Cleanup(give)
	return give
}

// The planted fault: the only terminal with room to give is busy as another
// is opened, or made larger, and is free a moment later. The control: it is
// waited for. A pool is full when nobody has room to give, not when nobody
// could be asked.
func TestBusyTerminalIsWaitedForBeforeThePoolIsFull(t *testing.T) {
	lim := Limits{Terminal: 16 << 20, Machine: 64 << 20}
	t.Run("another is opened", func(t *testing.T) {
		p := livePool(t, lim)
		s := fullOfText(t, p)
		leave(t, p, p.high(), 1<<20)
		waited := whenBusy(p, busy(t, s))
		if _, err := p.New(80, 24); err != nil || !waited() {
			t.Errorf("a terminal opened while the one to cut is busy: %v; waited for: %v", err, waited())
		}
	})
	t.Run("it has none to give, and room comes from elsewhere", func(t *testing.T) {
		p := livePool(t, lim)
		s := fullOfText(t, p)
		leave(t, p, p.high(), 1<<20)
		free := busy(t, s)
		waited := whenBusy(p, func() {
			s.spent = true
			p.give(8 << 20)
			free()
		})
		if _, err := p.New(80, 24); err != nil || !waited() {
			t.Errorf("a terminal opened with room for it: %v; waited for the busy one: %v", err, waited())
		}
	})
	t.Run("another is made larger", func(t *testing.T) {
		p := livePool(t, lim)
		a, err := p.New(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		s := fullOfText(t, p)
		leave(t, p, lim.Machine, 9<<20)
		waited := whenBusy(p, busy(t, s))
		if err := a.Resize(500, 480); err != nil || !waited() {
			t.Errorf("a terminal made larger while the one to cut is busy: %v; waited for: %v", err, waited())
		}
	})
}

// The planted fault: the only terminal with room to give stays busy. The
// control: the new terminal is refused once openWait is over, and the busy
// one goes on.
func TestTerminalThatStaysBusyIsNotWaitedForForGood(t *testing.T) {
	p := livePool(t, Limits{Terminal: 16 << 20, Machine: 64 << 20})
	s := fullOfText(t, p)
	leave(t, p, p.high(), 1<<20)
	free := busy(t, s)
	if err := opened(t, p); !errors.Is(err, ErrFull) {
		t.Errorf("a terminal opened with no room: %v", err)
	}
	free()
	// Often enough that whoever still waited for its lock has had it.
	on := make(chan struct{})
	go func() {
		defer close(on)
		for range 5000 {
			s.Write([]byte("on"))
		}
	}()
	select {
	case <-on:
	case <-time.After(30 * time.Second):
		t.Fatal("the busy terminal did not go on: its lock is not given back")
	}
	if s.Fault() != nil {
		t.Error(s.Fault())
	}
}

// The planted fault: the turns to copy are all taken, for good, when the busy
// terminals come free. The control: the wait for a turn is part of the wait
// for them, and the new terminal is refused.
func TestWaitForATurnIsPartOfTheWaitForABusyTerminal(t *testing.T) {
	p := livePool(t, Limits{Terminal: 16 << 20, Machine: 64 << 20})
	s := fullOfText(t, p)
	leave(t, p, p.high(), 1<<20)
	free := busy(t, s)
	whenBusy(p, func() {
		takeTurns(t, p)
		free()
	})
	if err := opened(t, p); !errors.Is(err, ErrFull) {
		t.Errorf("a terminal opened with no turn to make room: %v", err)
	}
	if s.spent {
		t.Error("the terminal that had no turn is marked as having no more to give")
	}
}

// The planted fault: four busy terminals come free with every turn to copy
// taken. The control: the one that is cut waits for its turn, and the three
// others go on meanwhile.
func TestOnlyTheTerminalThatIsCutIsHeld(t *testing.T) {
	p := livePool(t, Limits{Terminal: 16 << 20, Machine: 96 << 20})
	var all []*Screen
	for range 4 {
		all = append(all, fullOfText(t, p))
	}
	var free []func()
	for _, s := range all {
		free = append(free, busy(t, s))
	}
	var give func()
	freed := make(chan struct{})
	whenBusy(p, func() {
		give = takeTurns(t, p)
		for _, f := range free {
			f()
		}
		close(freed)
	})
	made := make(chan error, 1)
	go func() {
		asked := false
		made <- p.withRoom(time.Minute, func(<-chan struct{}) ([]*Screen, error) {
			if asked {
				return nil, nil
			}
			asked = true
			return all, ErrFull
		})
	}()
	select {
	case <-freed:
	case err := <-made:
		t.Fatalf("the busy terminals were not waited for: %v", err)
	}
	// Not by writing to them: a write may want a turn to copy for itself.
	had := make(chan struct{}, len(all))
	for _, s := range all {
		go func() {
			s.mu.Lock()
			s.mu.Unlock()
			had <- struct{}{}
		}()
	}
	late := time.After(20 * time.Second)
	for i := range len(all) - 1 {
		select {
		case <-had:
		case <-late:
			t.Fatalf("%d of the 3 terminals that are not cut can be had", i)
		}
	}
	give()
	if err := <-made; err != nil {
		t.Errorf("with a turn free there is no room: %v", err)
	}
	<-had
}

// The planted fault: a terminal that is waited for gives room each time and is
// busy again each time, and it is never enough. The control: the time to wait
// is for all of it, not for each.
func TestTimeToWaitForBusyTerminalsIsForAllOfThem(t *testing.T) {
	p := livePool(t, Limits{Terminal: 16 << 20, Machine: 64 << 20})
	s := fullOfText(t, p)
	const enough = 30
	tries := 0
	err := p.withRoom(openWait, func(<-chan struct{}) ([]*Screen, error) {
		if tries++; tries == enough {
			return nil, nil
		}
		s.Write(logLines(5000))
		s.mu.Lock()
		time.AfterFunc(openWait/5, s.mu.Unlock)
		return []*Screen{s}, ErrFull
	})
	if !errors.Is(err, ErrFull) {
		t.Errorf("after %d tries, each with a wait of a fifth of the time there is: %v", tries, err)
	}
}

// The planted fault: the first busy terminal to come free has nothing to give.
// The control: the next is waited for.
func TestEveryBusyTerminalIsAsked(t *testing.T) {
	p := livePool(t, Limits{Terminal: 16 << 20, Machine: 64 << 20})
	a, b := fullOfText(t, p), fullOfText(t, p)
	a.spent = true
	whenBusy(p, busy(t, a), busy(t, b))
	was := b.Memory()
	if !p.cutWhenFree([]*Screen{a, b}, nil) || b.Memory() >= was {
		t.Errorf("the second terminal gave no room: %d bytes, %d before", b.Memory(), was)
	}
}

// The planted fault: the room one busy terminal gives is not enough. The
// control: the next that is busy is waited for as well.
func TestBusyTerminalsAreCutUntilThereIsRoom(t *testing.T) {
	p := livePool(t, Limits{Terminal: 16 << 20, Machine: 64 << 20})
	all := []*Screen{fullOfText(t, p), fullOfText(t, p)}
	whenBusy(p, busy(t, all[0]), busy(t, all[1]))
	tries := 0
	if err := p.withRoom(time.Minute, func(<-chan struct{}) ([]*Screen, error) {
		if tries++; tries > len(all) {
			return nil, nil
		}
		return all[tries-1 : tries], ErrFull
	}); err != nil {
		t.Errorf("after %d tries, with room at the third: %v", tries, err)
	}
}

// The planted fault: a terminal is busy as the pool is first gone through, and
// free the next time. The control: it was asked, and is not reported busy.
func TestTerminalAskedInTheEndIsNotBusy(t *testing.T) {
	lim := Limits{Terminal: 16 << 20, Machine: 64 << 20}
	p := livePool(t, lim)
	a := fullOfText(t, p)
	fullOfText(t, p)
	free := busy(t, a)
	p.plantNow(func(at string, _ *term) {
		if at == "cut" {
			free()
		}
	})
	was := a.Memory()
	if left := p.fitBefore(nil, lim.Machine, nil); len(left) != 0 || a.Memory() >= was {
		t.Errorf("%d terminals reported busy; the one that was holds %d bytes, %d before", len(left), a.Memory(), was)
	}
}

// The planted fault: the pool is closed while a new terminal waits for a busy
// one. The control: it is refused as in a closed pool, not as in a full one.
func TestPoolClosedDuringTheWaitIsClosed(t *testing.T) {
	lim := Limits{Terminal: 16 << 20, Machine: 64 << 20}
	p := livePool(t, lim)
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	leave(t, p, lim.Machine, 1<<20)
	free := busy(t, s)
	closed := make(chan struct{})
	whenBusy(p, func() {
		go func() {
			defer close(closed)
			p.Close()
		}()
		for !p.isClosed() {
			runtime.Gosched()
		}
		free()
	})
	if err := opened(t, p); !errors.Is(err, ErrClosed) {
		t.Fatalf("a terminal opened as the pool was closed: %v", err)
	}
	<-closed
}

// The planted fault: while a waits for b to give it room, b is made larger
// too and has only a to have room from. The control: a terminal that waits
// holds no lock, its own neither, so b has its room from a and a then has
// what it asked for. With its own held, each would wait for the other.
func TestTerminalsMadeLargerDoNotWaitForEachOther(t *testing.T) {
	p := livePool(t, Limits{Terminal: 16 << 20, Machine: 64 << 20})
	a, b := fullOfText(t, p), fullOfText(t, p)
	leave(t, p, p.lim.Machine, 9<<20)
	// Neither has room to give itself.
	a.spent = true
	free := busy(t, b)
	var second error
	waited := whenBusy(p, func() {
		a.spent, b.spent = false, true
		free()
		second = b.Resize(500, 480)
	})
	first := a.Resize(500, 480)
	if first != nil || second != nil || !waited() {
		t.Errorf("made larger: %v and %v; waited for: %v", first, second, waited())
	}
}

// A terminal that grew to its limit and was cleared holds an instance that
// never shrank and next to nothing in it. The control: it is moved to a
// small instance with only a few megabytes free in the pool. Reckoned by
// the instance it has, the room for its copy was the whole of it, and the
// terminals with the most to give back were the ones that could not be cut.
func TestClearedTerminalIsCutWithLittleRoom(t *testing.T) {
	lim := Limits{Terminal: 16 << 20, Machine: 64 << 20}
	p := livePool(t, lim)
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.Write(logLines(40000))
	s.Write([]byte("\x1b[3J\x1b[2J\x1b[Hcleared\r\n"))
	big := s.Memory()
	if big < 12<<20 {
		t.Fatalf("the terminal holds %d bytes: the test needs one near its limit", big)
	}
	const free = 4 << 20
	held := lim.Machine - p.Memory() - free
	if !p.take(held) {
		t.Fatal("the rest of the pool could not be taken")
	}
	defer p.give(held)
	s.mu.Lock()
	if !p.shrunk(s, nil) {
		t.Errorf("a cleared terminal of %d bytes was not cut with %d bytes free", big, free)
	}
	if now := s.Memory(); now > big/2 {
		t.Errorf("after the cut the cleared terminal holds %d bytes, was %d", now, big)
	}
	if s.Faults() != 0 || !bytes.Contains(s.Snapshot(), []byte("cleared")) {
		t.Error("the terminal did not survive the cut")
	}
}

// The planted attack: a window of thirty full terminals is resized, every
// terminal at the same moment, again and again. Each resize copies its
// terminal through the collector's memory. The control: only a few copies
// are made at once, and the collector's memory in use grows by no more than
// a stated bound; without the turn it held a copy of every terminal.
func TestResizesAtOnceKeepTheCollectorsMemorySmall(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("floods thirty terminals")
	}
	const terminals, bound = 30, resizeHeapBound
	var copying, most atomic.Int64
	p := livePool(t, Limits{Terminal: 16 << 20, Machine: 512 << 20})
	var all []*Screen
	for range terminals {
		s, err := p.New(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, s)
	}
	floodAll(all, logLines(10000))
	inUse := func() uint64 {
		sample := []metrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
		metrics.Read(sample)
		return sample[0].Value.Uint64()
	}
	// Copies in flight, counted where they are made. Each stays a moment,
	// so that they overlap on a machine of few processors too.
	p.planted = func(where string, _ *term) {
		switch where {
		case "copying":
			n := copying.Add(1)
			for m := most.Load(); n > m && !most.CompareAndSwap(m, n); m = most.Load() {
			}
			time.Sleep(time.Millisecond)
		case "copied":
			copying.Add(-1)
		}
	}
	// The collector is held to a tenth of what is live while the terminals are resized, so
	// that what it has not yet collected is small whatever the heap the rest of the process
	// left it: at its own pace it lets that grow as large as all that is live, earlier tests'
	// too, and what is counted would be theirs.
	defer debug.SetGCPercent(debug.SetGCPercent(10))
	runtime.GC()
	before := inUse()
	var peak atomic.Uint64
	end, ended := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(ended)
		for {
			if n := inUse(); n > peak.Load() {
				peak.Store(n)
			}
			select {
			case <-end:
				return
			case <-time.After(time.Millisecond):
			}
		}
	}()
	var taken atomic.Int64
	for round := range 4 {
		var wg sync.WaitGroup
		for _, s := range all {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if s.Resize(uint16(72+round*4), uint16(20+round*2)) == nil {
					taken.Add(1)
				}
			}()
		}
		wg.Wait()
	}
	close(end)
	<-ended
	grew := peak.Load() - min(before, peak.Load())
	t.Logf("%d terminals resized 4 times at once, %d resizes taken, %d copies in flight at most: the collector's memory in use rose by %.1f MiB at most", terminals, taken.Load(), most.Load(), float64(grew)/(1<<20))
	if n := most.Load(); n > copyTurns {
		t.Errorf("%d copies were in flight at once, over %d", n, copyTurns)
	} else if n < 2 {
		t.Errorf("%d copies were in flight at once: the test shows nothing", n)
	}
	if grew > bound {
		t.Errorf("the collector's memory in use rose by %d bytes, over %d", grew, uint64(bound))
	}
	if taken.Load() < 2*terminals {
		t.Errorf("%d resizes were taken: the test shows little", taken.Load())
	}
	for i, s := range all {
		if s.Faults() != 0 {
			t.Errorf("terminal %d: the library failed", i)
		}
	}
}

// What thirty resizes at once may add to the collector's memory in use: the
// copies in flight, copyTurns of them, each a terminal's binary form of a few
// megabytes and as much again in the slices it grew through, some twenty
// megabytes in all; and what is dead and not yet collected, a tenth of what
// is live with the collector held to it. A copy of every terminal at once
// is some seventy to ninety megabytes.
const resizeHeapBound = 48 << 20

// The planted fault: the system opens no more of an instance's reservation,
// as one that keeps strict accounts does when it has no more to promise.
// The control: a terminal that could not grow into its first screen is
// refused as one the machine has no room for; a terminal that is there and
// is refused memory for its output begins again and goes on; and in both
// nothing stays counted that is not held, and nothing panics.
func TestNoMoreMemoryToOpen(t *testing.T) {
	if !mapped {
		t.Skip("instances' memory is the collector's on this system")
	}
	p := livePool(t, Limits{})
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	eng, _ := p.engine()
	// An instance is given its first memory and not what a terminal needs.
	eng.dry = s.m.memBytes() - pageSize
	was := p.Memory()
	if again, err := p.New(80, 24); !errors.Is(err, ErrFull) {
		t.Errorf("a terminal whose instance could not grow: %v", err)
		if again != nil {
			again.Close()
		}
	}
	if n := instances(p); n != 1 || p.Memory() != was {
		t.Errorf("after the refusal %d instances are open and %d bytes counted; 1 and %d before", n, p.Memory(), was)
	}
	eng.dry = 0
	// The terminal that is there can open one megabyte more and no further.
	dry := s.m.memBytes() + 1<<20
	s.m.mem.dry = dry
	text := logLines(2000)
	for range 20 {
		s.Write(text)
		if n := unaccounted(p, []*Screen{s}); n != 0 {
			t.Fatalf("%d bytes are counted that no screen holds", n)
		}
	}
	s.Write([]byte("\r\nstill here\r\n"))
	s.mu.Lock()
	held, same := s.m.memBytes(), s.m.mem.dry == dry
	s.mu.Unlock()
	// The library refused memory may have gone on without a row it was
	// writing: the terminal begins again, and says so, rather than keep a
	// screen the program did not draw.
	if !errors.Is(s.Fault(), ErrRestarted) {
		t.Errorf("a terminal whose library was refused memory went on without being begun again: %v", s.Fault())
	}
	if same && held > dry {
		t.Errorf("the instance holds %d bytes and the system opened no more than %d", held, dry)
	}
	if errors.Is(s.Fault(), ErrEnded) || !bytes.Contains(s.Snapshot(), []byte("still here")) {
		t.Errorf("the terminal did not go on: %v", s.Fault())
	}
	t.Logf("with no more memory to open the terminal holds %d bytes, keeps %d rows and failed %d times", held, s.t.scrollbackRows(), s.Faults())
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
	var space syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_AS, &space); err == nil && space.Cur < 2*n*each {
		t.Skipf("the process may map %d bytes in all: no room for the test's reservations", space.Cur)
	}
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
	// Rounds by processor: on few, a round takes longer and no more of it
	// overlaps.
	pools, rounds := 3, min(max(2*runtime.GOMAXPROCS(0), 5), 24)
	if testing.Short() || raceBuild {
		pools, rounds = 2, min(rounds, 12)
	}
	text := logLines(100)
	for range pools {
		// A machine's limit these few terminals and their copies cannot
		// reach: growth refused in the middle of a call can fail the library,
		// and a failure is what the test takes for a slice read too late.
		p := NewPool(Limits{Terminal: 4 << 20, Machine: 256 << 20})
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
			var faults atomic.Uint64
			// Each kind of use says when one of it was done: the close comes
			// only when each has been, so that it lands on use.
			var kinds []chan struct{}
			kind := func() (done func()) {
				c := make(chan struct{})
				kinds = append(kinds, c)
				return sync.OnceFunc(func() { close(c) })
			}
			loop := func(done func(), fn func(i int)) {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for i := 0; ; i++ {
						select {
						case <-stop:
							return
						default:
							fn(i)
							done()
						}
					}
				}()
			}
			written, drawn, resized, made := kind(), kind(), kind(), kind()
			for _, s := range all {
				loop(written, func(i int) {
					if i%7 == 0 {
						s.Write([]byte("\x1b[?1049h"))
					}
					s.Write(text)
					s.Effects()
				})
				loop(drawn, func(int) { s.Snapshot() })
				loop(resized, func(i int) { s.Resize(uint16(40+i%80), uint16(10+i%30)) })
			}
			// And terminals being made as the others, or the pool, close.
			loop(made, func(int) {
				if s, err := p.New(80, 24); err == nil {
					s.Write(text)
					faults.Add(s.Faults())
					s.Close()
				}
			})
			for _, c := range kinds {
				<-c
			}
			// Then anywhere within the next few of them. A yield in place of the
			// sleep waits out a whole slice of every busy goroutine on a machine
			// of few processors, seconds a round.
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
			for _, s := range all {
				faults.Add(s.Faults())
			}
			if n := faults.Load(); n != 0 {
				t.Fatalf("%d failures of the library or of the package were recorded", n)
			}
			if n, m := instances(p), p.held.Load(); n != 0 || m != 0 {
				t.Fatalf("%d instances are open and %d bytes counted after every terminal was closed", n, m)
			}
		}
	}
}

// The planted fault: the pool is closed while a terminal is being made,
// whose instance no screen's lock answers for yet. The control: the close
// waits for it, and the terminal is then refused; the runtime closed under
// its call would be a race inside the runtime.
func TestPoolCloseWaitsForATerminalBeingMade(t *testing.T) {
	p := NewPool(Limits{})
	entered, release := p.HoldAt("start")
	made := make(chan error, 1)
	go func() {
		_, err := p.New(80, 24)
		made <- err
	}()
	<-entered
	closed := make(chan struct{})
	go func() { p.Close(); close(closed) }()
	select {
	case <-closed:
		t.Error("the pool closed under a terminal that was being made")
	case <-time.After(100 * time.Millisecond):
	}
	release()
	<-closed
	if err := <-made; !errors.Is(err, ErrClosed) {
		t.Errorf("a terminal made as its pool closed: %v", err)
	}
	if n, m := instances(p), p.held.Load(); n != 0 || m != 0 {
		t.Errorf("%d instances are open and %d bytes counted after the close", n, m)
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

// A pool that has been closed is the collector's to free, with its engine and
// the module compiled for it, megabytes each. What a frame's first read finds
// of the module's layout is the engine's: held anywhere else by engine, it
// would keep every closed pool's for as long as the process lives. The case:
// a pool whose terminal made a frame, closed.
func TestClosedPoolIsNotKept(t *testing.T) {
	p := NewPool(Limits{})
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	s.Write([]byte("hello\r\n"))
	if _, _, err := s.Frame(0, 0); err != nil {
		t.Fatal(err)
	}
	e := p.eng
	e.layoutMu.Lock()
	checked := e.layoutChecked
	e.layoutMu.Unlock()
	if !checked {
		t.Fatal("the frame did not look at the module's layout: the test plants nothing")
	}
	kept := weak.Make(e)
	s.Close()
	p.Close()
	for range 10 {
		runtime.GC()
		if kept.Value() == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Error("a closed pool's engine is still held after ten collections")
}
