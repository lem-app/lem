// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package vtfidelity

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"testing"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

// The vendored module: libghostty-vt's published wasm32-freestanding build,
// the size-optimised one. scripts/vt-corpus.sh wasm fetches it again and
// checks the release's signature.
const (
	wasmPath   = "../engine/resources/screen/wasm/ghostty-vt-1.0.2-small.wasm"
	wasmSHA256 = "db63f0ed3525b5b562bdc80158bdca2bbdc1e978f8db5baf28d0db56b3fbdc2a"
)

func readWasm(t testing.TB, path, sum string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := sha256.Sum256(b); sum != "" && hex.EncodeToString(got[:]) != sum {
		t.Fatalf("%s is not the pinned module: sha256 %x, want %s", path, got, sum)
	}
	return b
}

// wazeroRuntime compiles the module once; each instance has its own memory.
type wazeroRuntime struct {
	ctx context.Context
	rt  wazero.Runtime
	cm  wazero.CompiledModule
}

func newWazeroRuntime(t testing.TB, wasm []byte) *wazeroRuntime {
	t.Helper()
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	cm, err := rt.CompileModule(ctx, wasm)
	if err != nil {
		t.Fatal(err)
	}
	// A freestanding module asks nothing of its host; one that started to
	// would get whatever a host module here handed it.
	if n := len(cm.ImportedFunctions()) + len(cm.ImportedMemories()); n != 0 {
		t.Fatalf("the module has %d imports, want none", n)
	}
	return &wazeroRuntime{ctx, rt, cm}
}

func (r *wazeroRuntime) close() { r.rt.Close(r.ctx) }

func (r *wazeroRuntime) instance() machine {
	mod, err := r.rt.InstantiateModule(r.ctx, r.cm, wazero.NewModuleConfig().WithName(""))
	if err != nil {
		panic(err)
	}
	return &wazeroMachine{ctx: r.ctx, mod: mod, fn: map[string]api.Function{}}
}

type wazeroMachine struct {
	ctx  context.Context
	mod  api.Module
	fn   map[string]api.Function
	args [8]uint64
}

func (m *wazeroMachine) call(name string, args ...uint32) uint32 {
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

func (m *wazeroMachine) view(p, n uint32) []byte {
	b, ok := m.mod.Memory().Read(p, n)
	if !ok {
		panic(fmt.Sprintf("memory range %d+%d is outside the module's %d bytes", p, n, m.mod.Memory().Size()))
	}
	return b
}

func (m *wazeroMachine) memBytes() uint32 { return m.mod.Memory().Size() }
func (m *wazeroMachine) close()           { m.mod.Close(m.ctx) }
