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

// Command vtwasm is a THROWAWAY SPIKE: libghostty-vt's wasm32-freestanding
// build run in pure Go with wazero (CGO_ENABLED=0). It calls the C ABI
// exports directly.
//
//	vtwasm info WASM
//	vtwasm snap WASM REC COLS ROWS OUT.vt
//	vtwasm bench WASM FILE MB
//	vtwasm mem WASM REC N [shared]
package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

var _ = http.DefaultClient

var ctx = context.Background()

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func atoi(s string) int { n, err := strconv.Atoi(s); must(err); return n }

type VT struct {
	mod api.Module
	mem api.Memory
	fn  map[string]api.Function
	buf uint32 // 64 KiB write buffer
	tmp uint32 // 64 bytes of scratch
}

const bufSize = 64 << 10

func (v *VT) call(name string, args ...uint64) uint64 {
	f := v.fn[name]
	if f == nil {
		f = v.mod.ExportedFunction(name)
		if f == nil {
			must(fmt.Errorf("no export %s", name))
		}
		v.fn[name] = f
	}
	r, err := f.Call(ctx, args...)
	must(err)
	if len(r) == 0 {
		return 0
	}
	return r[0]
}

func (v *VT) ok(name string, args ...uint64) {
	if r := int32(v.call(name, args...)); r != 0 {
		must(fmt.Errorf("%s returned %d", name, r))
	}
}

func (v *VT) u32(p uint32) uint32 { x, _ := v.mem.ReadUint32Le(p); return x }

type rt struct {
	r  wazero.Runtime
	cm wazero.CompiledModule
}

func newRT(path string) *rt {
	wasm, err := os.ReadFile(path)
	must(err)
	r := wazero.NewRuntimeWithConfig(ctx, wazero.NewRuntimeConfig())
	cm, err := r.CompileModule(ctx, wasm)
	must(err)
	// Stub every import (a freestanding module should have few or none).
	byMod := map[string]wazero.HostModuleBuilder{}
	for _, f := range cm.ImportedFunctions() {
		m, name, _ := f.Import()
		b, ok := byMod[m]
		if !ok {
			b = r.NewHostModuleBuilder(m)
			byMod[m] = b
		}
		fname := name
		b.NewFunctionBuilder().WithGoModuleFunction(api.GoModuleFunc(func(ctx context.Context, mod api.Module, stack []uint64) {
			fmt.Fprintln(os.Stderr, "import called:", fname)
		}), f.ParamTypes(), f.ResultTypes()).Export(name)
	}
	for _, b := range byMod {
		_, err := b.Instantiate(ctx)
		must(err)
	}
	return &rt{r: r, cm: cm}
}

func (r *rt) instance() *VT {
	mod, err := r.r.InstantiateModule(ctx, r.cm, wazero.NewModuleConfig().WithName(""))
	must(err)
	v := &VT{mod: mod, mem: mod.Memory(), fn: map[string]api.Function{}}
	v.buf = uint32(v.call("ghostty_wasm_alloc", bufSize))
	v.tmp = uint32(v.call("ghostty_wasm_alloc", 64))
	return v
}

type term struct {
	v *VT
	h uint64
}

func (v *VT) newTerm(cols, rows int) term {
	slot := v.call("ghostty_wasm_alloc_opaque")
	v.ok("ghostty_terminal_new", 0, slot, uint64(cols), uint64(rows))
	h := v.call("ghostty_wasm_take_opaque", slot)
	v.call("ghostty_wasm_free_opaque", slot)
	v.mem.WriteUint32Le(v.tmp, 10000) // size_t is 4 bytes on wasm32
	v.ok("ghostty_terminal_set", h, 29 /* SCROLLBACK_MAX_LINES */, uint64(v.tmp))
	v.mem.WriteUint32Le(v.tmp, 0xFFFFFFFF) // SIZE_MAX: no byte limit (the default is 10,000 bytes)
	v.ok("ghostty_terminal_set", h, 28 /* SCROLLBACK_MAX_BYTES */, uint64(v.tmp))
	return term{v, h}
}

func (t term) write(b []byte) {
	for len(b) > 0 {
		n := min(len(b), bufSize)
		t.v.mem.Write(t.v.buf, b[:n])
		t.v.call("ghostty_terminal_vt_write", t.h, uint64(t.v.buf), uint64(n))
		b = b[n:]
	}
}

func (t term) scrollbackRows() uint32 {
	t.v.ok("ghostty_terminal_get", t.h, 15 /* SCROLLBACK_ROWS */, uint64(t.v.tmp))
	return t.v.u32(t.v.tmp)
}

func (t term) formatVT() []byte {
	v := t.v
	slot := v.call("ghostty_wasm_alloc_opaque")
	v.ok("ghostty_formatter_terminal_new", 0, slot, t.h)
	f := v.call("ghostty_wasm_take_opaque", slot)
	v.call("ghostty_wasm_free_opaque", slot)
	set := func(opt uint64, val []byte) {
		v.mem.Write(v.tmp, val)
		v.ok("ghostty_formatter_set", f, opt, uint64(v.tmp))
	}
	le := func(x uint32) []byte { b := make([]byte, 4); binary.LittleEndian.PutUint32(b, x); return b }
	set(1, le(1))     // EMIT = VT
	set(2, []byte{1}) // UNWRAP = true
	set(3, []byte{0}) // TRIM = false
	set(5, le(0xFFF)) // EXTRAS = ALL
	out := v.tmp + 16
	v.ok("ghostty_formatter_format_alloc", f, 0, uint64(out), uint64(out+4))
	p, n := v.u32(out), v.u32(out+4)
	b, ok := v.mem.Read(p, n)
	if !ok {
		must(fmt.Errorf("format output out of range"))
	}
	res := append([]byte(nil), b...)
	v.call("ghostty_free", 0, uint64(p), uint64(n))
	v.call("ghostty_formatter_free", f)
	return res
}

func main() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: vtwasm info|snap|bench|mem WASM ...")
		os.Exit(2)
	}
	cmd, wasmPath := os.Args[1], os.Args[2]
	t0 := time.Now()
	r := newRT(wasmPath)
	compile := time.Since(t0)
	switch cmd {
	case "info":
		st, _ := os.Stat(wasmPath)
		fmt.Printf("wasm %s: %d B, compile %v, imports=%d, exports=%d\n", wasmPath, st.Size(), compile,
			len(r.cm.ImportedFunctions()), len(r.cm.ExportedFunctions()))
		for _, f := range r.cm.ImportedFunctions() {
			m, n, _ := f.Import()
			fmt.Printf("  import %s.%s\n", m, n)
		}
		for _, m := range r.cm.ImportedMemories() {
			mm, n, _ := m.Import()
			fmt.Printf("  imported memory %s.%s\n", mm, n)
		}
		t1 := time.Now()
		v := r.instance()
		fmt.Printf("  instantiate %v, initial memory %d KiB\n", time.Since(t1), v.mem.Size()>>10)
	case "snap":
		rec, err := os.ReadFile(os.Args[3])
		must(err)
		v := r.instance()
		t := v.newTerm(atoi(os.Args[4]), atoi(os.Args[5]))
		t.write(rec)
		t1 := time.Now()
		out := t.formatVT()
		dt := time.Since(t1)
		must(os.WriteFile(os.Args[6], out, 0o644))
		fmt.Printf("snap wasm: scrollback_rows=%d, vt=%d B in %v\n", t.scrollbackRows(), len(out), dt)
	case "bench":
		data, err := os.ReadFile(os.Args[3])
		must(err)
		mb := atoi(os.Args[4])
		v := r.instance()
		t := v.newTerm(120, 40)
		n := 0
		t1 := time.Now()
		for n < mb<<20 {
			for off := 0; off < len(data); off += 32 << 10 {
				end := min(off+32<<10, len(data))
				t.write(data[off:end])
				n += end - off
			}
		}
		el := time.Since(t1)
		fmt.Printf("bench wasm %s %s: %d MiB, parse %.1f MB/s\n", wasmPath, os.Args[3], n>>20, float64(n)/1e6/el.Seconds())
	case "mem":
		rec, err := os.ReadFile(os.Args[3])
		must(err)
		count := atoi(os.Args[4])
		shared := len(os.Args) > 5 && os.Args[5] == "shared"
		rss0 := rssKiB()
		var mems []uint32
		var one *VT
		for i := 0; i < count; i++ {
			v := one
			if v == nil || !shared {
				v = r.instance()
				one = v
			}
			t := v.newTerm(120, 40)
			for k := 0; k < 100 && t.scrollbackRows() < 10000; k++ {
				t.write(rec)
			}
			mems = append(mems, v.mem.Size())
		}
		runtime.GC()
		rss1 := rssKiB()
		var tot uint64
		for _, m := range mems {
			tot += uint64(m)
		}
		if shared {
			fmt.Printf("mem wasm shared instance: %d terminals, linear memory %d KiB total (%d KiB/terminal), RSS delta %d KiB/terminal\n",
				count, one.mem.Size()>>10, uint64(one.mem.Size())>>10/uint64(count), (rss1-rss0)/int64(count))
		} else {
			fmt.Printf("mem wasm instance per terminal: %d terminals, linear memory %d KiB/terminal, RSS delta %d KiB/terminal\n",
				count, tot>>10/uint64(count), (rss1-rss0)/int64(count))
		}
	}
}

func rssKiB() int64 {
	b, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return 0
	}
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, "VmRSS:") {
			f := strings.Fields(l)
			n, _ := strconv.ParseInt(f[1], 10, 64)
			return n
		}
	}
	return 0
}
