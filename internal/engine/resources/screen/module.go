// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"regexp"
	"sync"
	"sync/atomic"

	_ "embed"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/experimental"
)

// libghostty-vt's published wasm32-freestanding build, the size-optimised
// one, as its release signs it. scripts/vt-corpus.sh wasm fetches it again,
// checks the release's signature and compares it with this file.
//
//go:embed wasm/ghostty-vt-1.0.2-small.wasm
var vtWasm []byte

const vtWasmSHA256 = "db63f0ed3525b5b562bdc80158bdca2bbdc1e978f8db5baf28d0db56b3fbdc2a"

// ErrModule is returned when the module is not the pinned one, or asks
// something of its host.
var ErrModule = errors.New("screen: not the pinned libghostty-vt module")

// ErrUncounted is returned for a terminal whose instance got memory that
// was not counted: the limits would not hold for it, so there is none.
var ErrUncounted = errors.New("screen: the module's memory is not counted against the limits")

// checkModule refuses any bytes but the pinned module's: what runs with a
// terminal's whole contents in its memory is the build whose provenance was
// checked, and no other.
func checkModule(wasm []byte) error {
	want, _ := hex.DecodeString(vtWasmSHA256)
	got := sha256.Sum256(wasm)
	if subtle.ConstantTimeCompare(got[:], want) != 1 {
		return fmt.Errorf("%w: sha256 %x", ErrModule, got)
	}
	return nil
}

const (
	hostName = "lem"
	pageSize = 64 << 10
)

// engine is the compiled module and the runtime it is instantiated in:
// one a process, however many terminals.
type engine struct {
	ctx context.Context
	rt  wazero.Runtime
	vt  wazero.CompiledModule
	seq atomic.Uint64
	// The pool whose limit every instance's memory is counted against.
	p *Pool
	// The most one instance's memory may hold.
	max uint64
	// The most it may hold but while the library writes a terminal out
	// (linear.open); none when it is max.
	share uint64
	// Instances made and not closed.
	live atomic.Int64
	// For the tests: instances are made without this package's memory.
	unhooked bool
	// For the tests: the system has no memory to map for an instance, or
	// opens no more of an instance's reservation than dry bytes.
	starved bool
	dry     uint64
	// What checkLayout found of the module, once it has looked.
	layoutMu      sync.Mutex
	layoutChecked bool
	layout        error
}

type machineKey struct{}

// newEngine compiles wasm, which takes most of a second. No instance's
// memory can grow past maxBytes.
func newEngine(p *Pool, wasm []byte, maxBytes uint64) (*engine, error) {
	if err := checkModule(wasm); err != nil {
		return nil, err
	}
	return compileEngine(p, wasm, maxBytes)
}

// compiled keeps the machine code of what a runtime here compiled for the next one: a holder
// makes one pool, but a process that makes several (the tests make one a holder) would compile
// the same module again for each, which takes most of a second, and many under the race
// detector. It holds no instance and no memory of one.
var compiled = wazero.NewCompilationCache()

// compileEngine is newEngine after the checksum.
func compileEngine(p *Pool, wasm []byte, maxBytes uint64) (*engine, error) {
	ctx := context.Background()
	// The runtime refuses growth past its own limit without asking the
	// instance's memory (linear), which would then not know it was refused,
	// and a screen would go wrong unseen. So the runtime's limit is all a
	// wasm32 memory can address, and linear refuses, and knows, past
	// maxBytes.
	rt := wazero.NewRuntimeWithConfig(ctx, wazero.NewRuntimeConfig().WithMemoryLimitPages(1<<16).WithCompilationCache(compiled))
	fail := func(err error) (*engine, error) {
		rt.Close(ctx)
		return nil, err
	}
	i32 := api.ValueTypeI32
	_, err := rt.NewHostModuleBuilder(hostName).
		NewFunctionBuilder().WithGoModuleFunction(api.GoModuleFunc(hostReply), []api.ValueType{i32, i32, i32, i32}, nil).Export("reply").
		NewFunctionBuilder().WithGoModuleFunction(api.GoModuleFunc(hostWrite), []api.ValueType{i32, i32, i32}, []api.ValueType{i32}).Export("write").
		NewFunctionBuilder().WithGoModuleFunction(api.GoModuleFunc(hostRead), []api.ValueType{i32, i32, i32, i32}, []api.ValueType{i32}).Export("read").
		NewFunctionBuilder().WithGoModuleFunction(api.GoModuleFunc(hostBell), []api.ValueType{i32, i32}, nil).Export("bell").
		Instantiate(ctx)
	if err != nil {
		return fail(err)
	}
	cm, err := rt.CompileModule(ctx, wasm)
	if err != nil {
		return fail(err)
	}
	// A freestanding module asks nothing of its host; one that started to
	// would be handed whatever a host module here exported.
	if n := len(cm.ImportedFunctions()) + len(cm.ImportedMemories()); n != 0 {
		return fail(fmt.Errorf("%w: it has %d imports", ErrModule, n))
	}
	return &engine{ctx: ctx, rt: rt, vt: cm, p: p, max: maxBytes}, nil
}

// linear is one instance's memory. It grows only while the instance stays
// under its own limit and the pool under the machine's; refused, the module
// is told it is out of memory, which the library answers by dropping
// scrollback. Every byte an instance holds, a terminal's own or a copy's
// made for a moment, is counted the same way.
//
// Where the system has them (mapped), the memory is a mapping of the
// instance's own and not the collector's: the whole of what the instance may
// ever hold is reserved once, without access and at no cost, and growing
// opens more of it. So growth moves and copies nothing, the pool's count is
// what the process holds for the instance, and release gives it back to the
// system at once. Memory of the collector's would stay with the process
// until a collection found it and for long after, uncounted: several times
// the machine's limit under a flood.
//
// A mapping is not kept alive by the slices over it, so no slice of an
// instance's memory may be read after release, and none is:
//
//   - release is called by machine.close alone, after the instance is closed,
//     and by engine.machine for an instance that never came to be. Free,
//     which the runtime calls when an instance closes or the whole runtime
//     does, gives back nothing: the runtime can close under a terminal that
//     is in the middle of a call, and that terminal's own close comes later.
//   - A machine is closed by the one goroutine that has it: under its
//     screen's lock when it is a terminal's, or by the function that made it
//     when it is a copy no screen has yet. A call into the instance is made
//     under the same hold, so none is in flight at a close.
//   - Each slice of the memory is read or written and dropped before the
//     next call into the instance (machine.view, and the three host
//     functions, which run inside a call): what leaves is copied out, into a
//     buffer of the collector's. A closed machine gives no view and takes no
//     call; it panics instead, which ends its terminal and no other.
//   - machine.close drops what it holds of the instance, so that nothing
//     reachable still points into the mapping once it is gone.
type linear struct {
	p   *Pool
	max uint64
	// The most the instance grows to but while open, when not zero; while
	// open, up to max.
	share uint64
	open  bool
	// The instance was refused memory it asked for since this was last
	// cleared: the library may have gone on without what it wanted it for.
	denied bool
	// The reservation, where mapped: len is what was opened of it.
	buf  []byte
	held atomic.Uint64
	// The pool, or the system, had no room for what was asked.
	full bool
	// Taken from the pool ahead of the instance, for it to grow into.
	ahead uint64
	// Given back; never twice.
	released bool
	starved  bool
	dry      uint64
}

// limit is the most the instance may grow to now.
func (l *linear) limit() uint64 {
	if l.open || l.share == 0 {
		return l.max
	}
	return min(l.share, l.max)
}

func (l *linear) Reallocate(size uint64) []byte {
	if l.released || size > l.limit() {
		l.denied = true
		return nil
	}
	held := l.held.Load()
	if size <= held {
		l.buf = l.buf[:size]
		return l.lent()
	}
	want := size
	if !mapped {
		// Room ahead, so that not every page more is a copy of the whole;
		// and none ahead when the machine has no more than what is asked.
		want = min(max(size, held+held/4), l.limit())
	}
	if !l.draw(want - held) {
		if want = size; !l.draw(want - held) {
			l.full, l.denied = true, true
			return nil
		}
	}
	if !l.grow(size, want) {
		l.p.give(want - held)
		l.full, l.denied = true, true
		return nil
	}
	l.held.Store(want)
	return l.lent()
}

// lent is the memory as the runtime is given it. Where it is a mapping the
// slice ends where the memory that is open ends: a runtime whose instance
// was closed under a call no longer asks here for more and appends to what
// it has, and with nothing behind the slice that is a copy into memory of
// the collector's, never a write into the reservation, which would end the
// process.
func (l *linear) lent() []byte {
	if mapped {
		return l.buf[:len(l.buf):len(l.buf)]
	}
	return l.buf
}

// draw counts n more bytes for the instance: of what was taken ahead for it
// first, and of the pool for the rest.
func (l *linear) draw(n uint64) bool {
	ahead := min(n, l.ahead)
	if !l.p.take(n - ahead) {
		return false
	}
	l.ahead -= ahead
	return true
}

// settle gives back what was taken ahead and not grown into.
func (l *linear) settle() {
	l.p.give(l.ahead)
	l.ahead = 0
}

// grow makes buf size bytes long with want bytes behind it, the new ones
// zero, and reports whether the system had them.
func (l *linear) grow(size, want uint64) bool {
	if !mapped {
		buf := make([]byte, size, want)
		copy(buf, l.buf)
		l.buf = buf
		return true
	}
	if l.buf == nil {
		buf, err := reserve(l.max)
		if err == nil && l.starved {
			unreserve(buf)
			err = ErrFull
		}
		if err != nil {
			return false
		}
		l.buf = buf[:0]
	}
	// A reservation is used by one instance and then unmapped, never by a
	// second: what is opened here was never written to, and reads as zero.
	if l.dry != 0 && size > l.dry {
		return false
	}
	if err := commit(l.buf[:cap(l.buf)], l.held.Load(), size); err != nil {
		return false
	}
	l.buf = l.buf[:size]
	return true
}

// refused is err, or ErrFull when the instance failed for want of memory in
// the pool: others grew between the count that let it be made and its own
// first memory, and the pool may have room again by the time anyone looks.
func (l *linear) refused(err error) error {
	if l.full {
		return fmt.Errorf("%w: an instance got no memory", ErrFull)
	}
	return err
}

// Free is the runtime's word that the instance is closed. The memory is
// given back by release, when whoever has the instance is done with it.
func (l *linear) Free() {}

// release gives the memory back to the system and its count to the pool.
// A mapping the system would not take back is still the process's, and
// stays counted.
func (l *linear) release() {
	if l.released {
		return
	}
	l.released = true
	l.settle()
	buf := l.buf
	l.buf = nil
	if mapped && buf != nil {
		if err := unreserve(buf[:cap(buf)]); err != nil {
			kept.Do(func() {
				log.Printf("screen: an instance's memory was not given back to the system and stays counted: %v", err)
			})
			return
		}
	}
	l.p.give(l.held.Swap(0))
}

// Said once a process: it does not happen, and if it did it would for
// every instance.
var kept sync.Once

func (e *engine) close() { e.rt.Close(e.ctx) }

// copyTurn waits for a turn to copy a terminal; done gives it up.
func (e *engine) copyTurn() (done func()) {
	done, _ = e.copyTurnBefore(nil)
	return done
}

// copyTurnBefore is copyTurn for a caller that waits until over is closed; ok
// is false when no turn was free by then.
func (e *engine) copyTurnBefore(over <-chan struct{}) (done func(), ok bool) {
	if e.p == nil {
		return func() {}, true
	}
	done = func() { <-e.p.copying }
	select {
	case e.p.copying <- struct{}{}:
		return done, true
	default:
	}
	select {
	case e.p.copying <- struct{}{}:
		return done, true
	case <-over:
		return nil, false
	}
}

// machine is one instance of the module, with a memory of its own, and the
// three functions of this package that the library can call back.
type machine struct {
	e      *engine
	ctx    context.Context
	mod    api.Module
	mem    *linear
	closed bool
	bridge api.Module
	code   wazero.CompiledModule
	fn     map[string]api.Function
	args   [8]uint64

	// Indices in the module's function table.
	fnReply, fnWrite, fnRead, fnBell uint32

	reply []byte // what the library wrote for the program
	bells int    // bells the program rang since they were last asked for
	// The library has the page's colours: without them it answers no colour query.
	coloured bool
	sink     func(p []byte) bool // where a writer's bytes go
	src      func(p []byte) int  // where a reader's bytes come from
}

// The most of the library's answers kept between two calls for them. A
// program gets one answer a query, each a few dozen bytes; one that floods
// queries and is not read loses answers, never output.
const replyMax = 64 << 10

func (e *engine) machine() (*machine, error) { return e.machineWith(0) }

// machineWith is machine for an instance that ahead bytes of the machine's
// limit were already taken for. They are the instance's from here: it grows
// into them first, and they go back with it should it not come to be.
func (e *engine) machineWith(ahead uint64) (m *machine, err error) {
	n := e.seq.Add(1)
	name := fmt.Sprintf("vt%d", n)
	mem := &linear{p: e.p, max: e.max, share: e.share, starved: e.starved, dry: e.dry, ahead: ahead}
	defer func() {
		if r := recover(); r != nil {
			// Also when the instance could not be given its first memory.
			if m != nil {
				m.close()
			}
			mem.release()
			m, err = nil, mem.refused(fmt.Errorf("screen: %v", r))
		}
	}()
	ctx := e.ctx
	if !e.unhooked {
		ctx = experimental.WithMemoryAllocator(ctx, experimental.MemoryAllocatorFunc(func(_, most uint64) experimental.LinearMemory {
			mem.max = min(mem.max, most)
			return mem
		}))
	}
	mod, err := e.rt.InstantiateModule(ctx, e.vt, wazero.NewModuleConfig().WithName(name))
	if err != nil {
		mem.release()
		return nil, mem.refused(err)
	}
	// Both limits are kept where the instance's memory is handed out. A
	// runtime that handed out memory of its own would leave the count at
	// nothing and the limits binding nothing, without a sign of it.
	if held, size := mem.held.Load(), uint64(mod.Memory().Size()); held == 0 || size > held {
		mod.Close(e.ctx)
		mem.release()
		return nil, fmt.Errorf("%w: an instance holds %d bytes and %d were counted", ErrUncounted, size, held)
	}
	m = &machine{e: e, mod: mod, mem: mem, fn: map[string]api.Function{}}
	e.live.Add(1)
	m.ctx = context.WithValue(e.ctx, machineKey{}, m)
	if m.code, err = e.rt.CompileModule(e.ctx, bridgeModule(name)); err != nil {
		m.close()
		return nil, err
	}
	if m.bridge, err = e.rt.InstantiateModule(e.ctx, m.code, wazero.NewModuleConfig().WithName(name+"-bridge")); err != nil {
		m.close()
		return nil, err
	}
	out, err := m.bridge.ExportedFunction("install").Call(m.ctx)
	if err != nil {
		m.close()
		return nil, err
	}
	base := uint32(out[0])
	m.fnReply, m.fnWrite, m.fnRead, m.fnBell = base, base+1, base+2, base+3
	return m, nil
}

func (m *machine) close() {
	if m.closed {
		return
	}
	m.closed = true
	m.e.live.Add(-1)
	if m.bridge != nil {
		m.bridge.Close(m.e.ctx)
	}
	if m.code != nil {
		m.code.Close(m.e.ctx)
	}
	m.mod.Close(m.e.ctx)
	// Nothing reachable is left pointing into the memory before it goes.
	m.mod, m.bridge, m.code, m.fn, m.sink, m.src = nil, nil, nil, nil, nil, nil
	m.mem.release()
}

// used is the name for a machine's use after its close, which nothing in the
// package does: its memory is gone, and a slice over it would be read from
// whatever the system has put there since, or from nothing.
const used = "screen: an instance was used after it was closed"

// A trap is what a failure of the library is raised as, to tell it from a
// failure of this package's own code: the first costs a terminal its
// contents, the second ends it.
type trap string

// call panics when the module traps; the callers at the package's edge
// recover.
func (m *machine) call(name string, args ...uint32) uint32 {
	if m.closed {
		panic(used)
	}
	f := m.fn[name]
	if f == nil {
		if f = m.mod.ExportedFunction(name); f == nil {
			panic(trap("the module exports no " + name))
		}
		m.fn[name] = f
	}
	stack := m.args[:max(len(args), 1)]
	for i, a := range args {
		stack[i] = uint64(a)
	}
	if err := f.CallWithStack(m.ctx, stack); err != nil {
		panic(trap(fmt.Sprintf("%s: %v", name, err)))
	}
	return uint32(stack[0])
}

// view is the module's memory itself, valid until the next call into it.
func (m *machine) view(p, n uint32) []byte {
	if m.closed {
		panic(used)
	}
	b, ok := m.mod.Memory().Read(p, n)
	if !ok {
		panic(trap(fmt.Sprintf("memory range %d+%d is outside the module's %d bytes", p, n, m.mod.Memory().Size())))
	}
	return b
}

// memBytes is what the instance's memory holds of the machine's limit.
func (m *machine) memBytes() uint64 { return m.mem.held.Load() }

func hostMachine(ctx context.Context) *machine {
	m, _ := ctx.Value(machineKey{}).(*machine)
	return m
}

// void reply(terminal, userdata, data, len)
// hostBell counts a bell the program rang (BEL), up to bellsMax until they are asked for.
func hostBell(ctx context.Context, _ api.Module, _ []uint64) {
	if m := hostMachine(ctx); m != nil && m.bells < bellsMax {
		m.bells++
	}
}

// The most bells counted between two asks: past it a ring changes nothing.
const bellsMax = 1 << 16

func hostReply(ctx context.Context, _ api.Module, stack []uint64) {
	m := hostMachine(ctx)
	if m == nil {
		return
	}
	if b, ok := m.mod.Memory().Read(uint32(stack[2]), uint32(stack[3])); ok && len(m.reply)+len(b) <= replyMax && fixedReply.Match(b) &&
		!kittyReply.Match(b) && (m.coloured || !colourReply.Match(b)) {
		m.reply = append(m.reply, b...)
	}
}

// fixedReply is every answer that is passed back to the program. An answer
// is written to the program's terminal as if typed, so one that carried
// text the program chose (a title, a directory, a status, a capability's
// name) would let output type a command. These carry numbers and fixed
// letters alone, and no line end: a control sequence with numeric
// parameters; the answer to a setting request (DECRQSS), numeric as well;
// a colour, as rgb: and hex digits. The
// library has more answers than these; none of the others is passed on.
var fixedReply = regexp.MustCompile(`^(?:` +
	`\x1b\[[<=>?]?[0-9;:]*[ $]?[@-Z\\^-~]` +
	`|\x1bP[01]\$r[0-9;:]*[ "$]?[a-zA-Z]?\x1b\\` +
	`|\x1b\][0-9]{1,4};(?:[0-9]{1,3};)?rgb:[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}(?:\x07|\x1b\\)` +
	`)+$`)

// kittyReply is the answer to the kitty keyboard query, which is never given: the page
// encodes keys the older way alone, and an answer would have a program send what it cannot.
// The terminal's name and version (XTVERSION) is not passed on either: it names the library,
// which invites a program to use what the page lacks.
var kittyReply = regexp.MustCompile(`^\x1b\[\?[0-9]*u$`)

// colourReply is an answer of a colour (OSC 4, 10, 11, 12): given only once the page has said
// its own, as the library's defaults are not what the page shows.
var colourReply = regexp.MustCompile(`^\x1b\]`)

// bool write(userdata, data, len)
func hostWrite(ctx context.Context, _ api.Module, stack []uint64) {
	m := hostMachine(ctx)
	ok := false
	if m != nil && m.sink != nil {
		if b, in := m.mod.Memory().Read(uint32(stack[1]), uint32(stack[2])); in {
			ok = m.sink(b)
		}
	}
	stack[0] = 0
	if ok {
		stack[0] = 1
	}
}

// bool read(userdata, buffer, capacity, *out_read)
func hostRead(ctx context.Context, _ api.Module, stack []uint64) {
	m := hostMachine(ctx)
	stack0 := uint64(0)
	if m != nil && m.src != nil {
		if b, in := m.mod.Memory().Read(uint32(stack[1]), uint32(stack[2])); in {
			n := m.src(b)
			if m.mod.Memory().WriteUint32Le(uint32(stack[3]), uint32(n)) {
				stack0 = 1
			}
		}
	}
	stack[0] = stack0
}

// bridgeModule is a module of three imported host functions and one
// exported function, install, which appends them to the function table of
// the instance named vt and returns the first one's index there.
//
// The library takes its callbacks as C function pointers, which in wasm are
// indices in the module's function table; the module exports its table,
// growable, for hosts to add theirs. Only code inside a module can put a
// function there, hence this one.
func bridgeModule(vt string) []byte {
	const i32, funcref = 0x7f, 0x70
	name := func(s string) []byte { return append([]byte{byte(len(s))}, s...) }
	cat := func(parts ...[]byte) (out []byte) {
		for _, p := range parts {
			out = append(out, p...)
		}
		return out
	}
	section := func(id byte, body []byte) []byte { return cat([]byte{id, byte(len(body))}, body) }
	types := []byte{5,
		0x60, 4, i32, i32, i32, i32, 0, // reply
		0x60, 3, i32, i32, i32, 1, i32, // write
		0x60, 4, i32, i32, i32, i32, 1, i32, // read
		0x60, 0, 1, i32, // install
		0x60, 2, i32, i32, 0, // bell
	}
	imports := cat([]byte{5},
		name(hostName), name("reply"), []byte{0x00, 0},
		name(hostName), name("write"), []byte{0x00, 1},
		name(hostName), name("read"), []byte{0x00, 2},
		name(hostName), name("bell"), []byte{0x00, 4},
		name(vt), name("__indirect_function_table"), []byte{0x01, funcref, 0x00, 0},
	)
	body := []byte{
		1, 1, i32, // one local: the table's size before it grew
		0xd0, funcref, // ref.null func
		0x41, 4, // i32.const 4
		0xfc, 0x0f, 0x00, // table.grow 0
		0x22, 0x00, // local.tee 0
		0x41, 0, // i32.const 0
		0x41, 4, // i32.const 4
		0xfc, 0x0c, 0x00, 0x00, // table.init 0 0: traps when the grow failed
		0x20, 0x00, // local.get 0
		0x0b,
	}
	return cat(
		[]byte{0x00, 'a', 's', 'm', 1, 0, 0, 0},
		section(1, types),
		section(2, imports),
		section(3, []byte{1, 3}),
		section(7, cat([]byte{1}, name("install"), []byte{0x00, 4})),
		section(9, []byte{1, 0x01, 0x00, 4, 0, 1, 2, 3}), // a passive segment of the four imports
		section(10, cat([]byte{1, byte(len(body))}, body)),
	)
}
