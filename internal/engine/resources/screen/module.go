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
}

type machineKey struct{}

// newEngine compiles wasm, which takes most of a second. No instance's
// memory can grow past maxBytes.
func newEngine(wasm []byte, maxBytes uint64) (*engine, error) {
	if err := checkModule(wasm); err != nil {
		return nil, err
	}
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
	return &engine{ctx: ctx, rt: rt, vt: cm}, nil
}

func (e *engine) close() { e.rt.Close(e.ctx) }

// machine is one instance of the module, with a memory of its own, and the
// three functions of this package that the library can call back.
type machine struct {
	e      *engine
	ctx    context.Context
	mod    api.Module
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
	mod, err := e.rt.InstantiateModule(e.ctx, e.vt, wazero.NewModuleConfig().WithName(name))
	if err != nil {
		return nil, err
	}
	m = &machine{e: e, mod: mod, fn: map[string]api.Function{}}
	m.ctx = context.WithValue(e.ctx, machineKey{}, m)
	defer func() {
		if r := recover(); r != nil {
			m.close()
			m, err = nil, fmt.Errorf("screen: %v", r)
		}
	}()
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
	if m.bridge != nil {
		m.bridge.Close(m.e.ctx)
	}
	if m.code != nil {
		m.code.Close(m.e.ctx)
	}
	m.mod.Close(m.e.ctx)
}

// call panics when the module traps; the callers at the package's edge
// recover.
func (m *machine) call(name string, args ...uint32) uint32 {
	f := m.fn[name]
	if f == nil {
		if f = m.mod.ExportedFunction(name); f == nil {
			panic("the module exports no " + name)
		}
		m.fn[name] = f
	}
	stack := m.args[:max(len(args), 1)]
	for i, a := range args {
		stack[i] = uint64(a)
	}
	if err := f.CallWithStack(m.ctx, stack); err != nil {
		panic(fmt.Sprintf("%s: %v", name, err))
	}
	return uint32(stack[0])
}

// view is the module's memory itself, valid until the next call into it.
func (m *machine) view(p, n uint32) []byte {
	b, ok := m.mod.Memory().Read(p, n)
	if !ok {
		panic(fmt.Sprintf("memory range %d+%d is outside the module's %d bytes", p, n, m.mod.Memory().Size()))
	}
	return b
}

func (m *machine) memBytes() uint64 { return uint64(m.mod.Memory().Size()) }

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
