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
	"regexp"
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
	// Instances made and not closed.
	live atomic.Int64
	// For the tests: instances are made without this package's memory.
	unhooked bool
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

// compileEngine is newEngine after the checksum.
func compileEngine(p *Pool, wasm []byte, maxBytes uint64) (*engine, error) {
	ctx := context.Background()
	rt := wazero.NewRuntimeWithConfig(ctx, wazero.NewRuntimeConfig().WithMemoryLimitPages(uint32(maxBytes/pageSize)))
	fail := func(err error) (*engine, error) {
		rt.Close(ctx)
		return nil, err
	}
	i32 := api.ValueTypeI32
	_, err := rt.NewHostModuleBuilder(hostName).
		NewFunctionBuilder().WithGoModuleFunction(api.GoModuleFunc(hostReply), []api.ValueType{i32, i32, i32, i32}, nil).Export("reply").
		NewFunctionBuilder().WithGoModuleFunction(api.GoModuleFunc(hostWrite), []api.ValueType{i32, i32, i32}, []api.ValueType{i32}).Export("write").
		NewFunctionBuilder().WithGoModuleFunction(api.GoModuleFunc(hostRead), []api.ValueType{i32, i32, i32, i32}, []api.ValueType{i32}).Export("read").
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
type linear struct {
	p    *Pool
	max  uint64
	buf  []byte
	held atomic.Uint64
	// The pool had no room for what was asked.
	full bool
}

func (l *linear) Reallocate(size uint64) []byte {
	if size <= uint64(cap(l.buf)) {
		l.buf = l.buf[:size]
		return l.buf
	}
	if size > l.max {
		return nil
	}
	// Room ahead, so that not every page more is a copy of the whole; and
	// none ahead when the machine has no more than what is asked.
	held := l.held.Load()
	want := min(max(size, held+held/4), l.max)
	if !l.p.take(want - held) {
		if want = size; !l.p.take(want - held) {
			l.full = true
			return nil
		}
	}
	buf := make([]byte, size, want)
	copy(buf, l.buf)
	l.buf = buf
	l.held.Store(want)
	return buf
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

func (l *linear) Free() {
	l.p.give(l.held.Swap(0))
	l.buf = nil
}

func (e *engine) close() { e.rt.Close(e.ctx) }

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
	fnReply, fnWrite, fnRead uint32

	reply []byte              // what the library wrote for the program
	sink  func(p []byte) bool // where a writer's bytes go
	src   func(p []byte) int  // where a reader's bytes come from
}

// The most of the library's answers kept between two calls for them. A
// program gets one answer a query, each a few dozen bytes; one that floods
// queries and is not read loses answers, never output.
const replyMax = 64 << 10

func (e *engine) machine() (m *machine, err error) {
	n := e.seq.Add(1)
	name := fmt.Sprintf("vt%d", n)
	mem := &linear{p: e.p, max: e.max}
	defer func() {
		if r := recover(); r != nil {
			// Also when the instance could not be given its first memory.
			if m != nil {
				m.close()
			}
			mem.Free()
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
		mem.Free()
		return nil, mem.refused(err)
	}
	// Both limits are kept where the instance's memory is handed out. A
	// runtime that handed out memory of its own would leave the count at
	// nothing and the limits binding nothing, without a sign of it.
	if held, size := mem.held.Load(), uint64(mod.Memory().Size()); held == 0 || size > held {
		mod.Close(e.ctx)
		mem.Free()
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
	m.fnReply, m.fnWrite, m.fnRead = base, base+1, base+2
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
	m.mem.Free()
}

// A trap is what a failure of the library is raised as, to tell it from a
// failure of this package's own code: the first costs a terminal its
// contents, the second ends it.
type trap string

// call panics when the module traps; the callers at the package's edge
// recover.
func (m *machine) call(name string, args ...uint32) uint32 {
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
func hostReply(ctx context.Context, _ api.Module, stack []uint64) {
	m := hostMachine(ctx)
	if m == nil {
		return
	}
	if b, ok := m.mod.Memory().Read(uint32(stack[2]), uint32(stack[3])); ok && len(m.reply)+len(b) <= replyMax && fixedReply.Match(b) {
		m.reply = append(m.reply, b...)
	}
}

// fixedReply is every answer that is passed back to the program. An answer
// is written to the program's terminal as if typed, so one that carried
// text the program chose (a title, a directory, a status, a capability's
// name) would let output type a command. These carry numbers and fixed
// letters alone, and no line end: a control sequence with numeric
// parameters; the answer to a setting request (DECRQSS), numeric as well;
// the terminal's name and version; a colour, as rgb: and hex digits. The
// library has more answers than these; none of the others is passed on.
var fixedReply = regexp.MustCompile(`^(?:` +
	`\x1b\[[<=>?]?[0-9;:]*[ $]?[@-Z\\^-~]` +
	`|\x1bP[01]\$r[0-9;:]*[ "$]?[a-zA-Z]?\x1b\\` +
	`|\x1bP>\|[A-Za-z0-9 ._()-]{1,48}\x1b\\` +
	`|\x1b\][0-9]{1,4};(?:[0-9]{1,3};)?rgb:[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}(?:\x07|\x1b\\)` +
	`)+$`)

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
	types := []byte{4,
		0x60, 4, i32, i32, i32, i32, 0, // reply
		0x60, 3, i32, i32, i32, 1, i32, // write
		0x60, 4, i32, i32, i32, i32, 1, i32, // read
		0x60, 0, 1, i32, // install
	}
	imports := cat([]byte{4},
		name(hostName), name("reply"), []byte{0x00, 0},
		name(hostName), name("write"), []byte{0x00, 1},
		name(hostName), name("read"), []byte{0x00, 2},
		name(vt), name("__indirect_function_table"), []byte{0x01, funcref, 0x00, 0},
	)
	body := []byte{
		1, 1, i32, // one local: the table's size before it grew
		0xd0, funcref, // ref.null func
		0x41, 3, // i32.const 3
		0xfc, 0x0f, 0x00, // table.grow 0
		0x22, 0x00, // local.tee 0
		0x41, 0, // i32.const 0
		0x41, 3, // i32.const 3
		0xfc, 0x0c, 0x00, 0x00, // table.init 0 0: traps when the grow failed
		0x20, 0x00, // local.get 0
		0x0b,
	}
	return cat(
		[]byte{0x00, 'a', 's', 'm', 1, 0, 0, 0},
		section(1, types),
		section(2, imports),
		section(3, []byte{1, 3}),
		section(7, cat([]byte{1}, name("install"), []byte{0x00, 3})),
		section(9, []byte{1, 0x01, 0x00, 3, 0, 1, 2}), // a passive segment of the three imports
		section(10, cat([]byte{1, byte(len(body))}, body)),
	)
}
