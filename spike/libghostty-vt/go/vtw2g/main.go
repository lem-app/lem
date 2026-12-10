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

// Command vtw2g is a THROWAWAY SPIKE: libghostty-vt's wasm module
// translated to plain Go by wasm2go (no cgo, no wasm runtime, no JIT).
//
//	vtw2g snap REC COLS ROWS OUT.vt
//	vtw2g bench FILE MB
//	vtw2g mem REC N
package main

import (
	"encoding/binary"
	"fmt"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	"lem.spike/libghosttyvt/vtw2g/wasmvt"
)

var _ = http.DefaultClient

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func atoi(s string) int { n, err := strconv.Atoi(s); must(err); return n }

type vt struct {
	m        *wasmvt.Module
	buf, tmp int32
}

func ok(name string, r int32) {
	if r != 0 {
		must(fmt.Errorf("%s returned %d", name, r))
	}
}

func newVT() *vt {
	m := wasmvt.New()
	return &vt{m: m, buf: m.Xghostty_wasm_alloc(64 << 10), tmp: m.Xghostty_wasm_alloc(64)}
}

func (v *vt) mem() []byte { return *v.m.Xmemory().Slice() }

func (v *vt) term(cols, rows int) int32 {
	slot := v.m.Xghostty_wasm_alloc_opaque()
	ok("terminal_new", v.m.Xghostty_terminal_new(0, slot, int32(cols), int32(rows)))
	h := v.m.Xghostty_wasm_take_opaque(slot)
	v.m.Xghostty_wasm_free_opaque(slot)
	binary.LittleEndian.PutUint32(v.mem()[v.tmp:], 10000)
	ok("terminal_set", v.m.Xghostty_terminal_set(h, 29, v.tmp))
	binary.LittleEndian.PutUint32(v.mem()[v.tmp:], 0xFFFFFFFF)
	ok("terminal_set", v.m.Xghostty_terminal_set(h, 28, v.tmp))
	return h
}

func (v *vt) write(h int32, b []byte) {
	for len(b) > 0 {
		n := min(len(b), 64<<10)
		copy(v.mem()[v.buf:], b[:n])
		v.m.Xghostty_terminal_vt_write(h, v.buf, int32(n))
		b = b[n:]
	}
}

func (v *vt) sbRows(h int32) uint32 {
	ok("terminal_get", v.m.Xghostty_terminal_get(h, 15, v.tmp))
	return binary.LittleEndian.Uint32(v.mem()[v.tmp:])
}

func (v *vt) format(h int32) []byte {
	slot := v.m.Xghostty_wasm_alloc_opaque()
	ok("formatter_new", v.m.Xghostty_formatter_terminal_new(0, slot, h))
	f := v.m.Xghostty_wasm_take_opaque(slot)
	v.m.Xghostty_wasm_free_opaque(slot)
	set := func(opt int32, val []byte) {
		copy(v.mem()[v.tmp:], val)
		ok("formatter_set", v.m.Xghostty_formatter_set(f, opt, v.tmp))
	}
	set(1, []byte{1, 0, 0, 0})
	set(2, []byte{1})
	set(3, []byte{0})
	set(5, []byte{0xff, 0x0f, 0, 0})
	out := v.tmp + 16
	ok("format_alloc", v.m.Xghostty_formatter_format_alloc(f, 0, out, out+4))
	p := binary.LittleEndian.Uint32(v.mem()[out:])
	n := binary.LittleEndian.Uint32(v.mem()[out+4:])
	res := append([]byte(nil), v.mem()[p:p+n]...)
	v.m.Xghostty_free(0, int32(p), int32(n))
	v.m.Xghostty_formatter_free(f)
	return res
}

func main() {
	switch os.Args[1] {
	case "snap":
		rec, err := os.ReadFile(os.Args[2])
		must(err)
		v := newVT()
		h := v.term(atoi(os.Args[3]), atoi(os.Args[4]))
		v.write(h, rec)
		out := v.format(h)
		must(os.WriteFile(os.Args[5], out, 0o644))
		fmt.Printf("snap wasm2go: scrollback_rows=%d, vt=%d B\n", v.sbRows(h), len(out))
	case "bench":
		data, err := os.ReadFile(os.Args[2])
		must(err)
		mb := atoi(os.Args[3])
		v := newVT()
		h := v.term(120, 40)
		n := 0
		t0 := time.Now()
		for n < mb<<20 {
			for off := 0; off < len(data); off += 32 << 10 {
				end := min(off+32<<10, len(data))
				v.write(h, data[off:end])
				n += end - off
			}
		}
		el := time.Since(t0)
		fmt.Printf("bench wasm2go %s: %d MiB, parse %.1f MB/s\n", os.Args[2], n>>20, float64(n)/1e6/el.Seconds())
	case "mem":
		rec, err := os.ReadFile(os.Args[2])
		must(err)
		count := atoi(os.Args[3])
		rss0 := rssKiB()
		var tot int
		for i := 0; i < count; i++ {
			v := newVT()
			h := v.term(120, 40)
			for k := 0; k < 100 && v.sbRows(h) < 10000; k++ {
				v.write(h, rec)
			}
			tot += len(v.mem())
		}
		runtime.GC()
		fmt.Printf("mem wasm2go module per terminal: %d terminals, linear memory %d KiB/terminal, RSS delta %d KiB/terminal\n",
			count, tot>>10/count, (rssKiB()-rss0)/int64(count))
	}
}

func rssKiB() int64 {
	b, _ := os.ReadFile("/proc/self/status")
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, "VmRSS:") {
			n, _ := strconv.ParseInt(strings.Fields(l)[1], 10, 64)
			return n
		}
	}
	return 0
}
