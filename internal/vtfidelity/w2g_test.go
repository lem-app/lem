// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build vtw2g

package vtfidelity

import "testing"

// The module translated to Go source by wasm2go: no runtime, each instance a
// Go value. The benchmark image generates the translation beside this file
// (docker/vt.Dockerfile); it is not checked in, and without this tag neither
// file is compiled.
func init() {
	moreCandidates = append(moreCandidates, candidate{
		name: "wasm2go, -small built without SIMD",
		start: func(*testing.T) (func() machine, func()) {
			return func() machine { return &w2gMachine{m: New()} }, func() {}
		},
	})
}

type w2gMachine struct{ m *Module }

func (w *w2gMachine) view(p, n uint32) []byte {
	mem := *w.m.Xmemory().Slice()
	return mem[p : p+n : p+n]
}

func (w *w2gMachine) memBytes() uint32 { return uint32(len(*w.m.Xmemory().Slice())) }
func (w *w2gMachine) close()           { w.m = nil }

// The translation gives every export a method of its own type, so a call by
// name is spelled out for each function the tests use.
func (w *w2gMachine) call(name string, a ...uint32) uint32 {
	i := func(k int) int32 { return int32(a[k]) }
	m := w.m
	switch name {
	case "ghostty_wasm_alloc":
		return uint32(m.Xghostty_wasm_alloc(i(0)))
	case "ghostty_wasm_alloc_opaque":
		return uint32(m.Xghostty_wasm_alloc_opaque())
	case "ghostty_wasm_take_opaque":
		return uint32(m.Xghostty_wasm_take_opaque(i(0)))
	case "ghostty_wasm_free_opaque":
		m.Xghostty_wasm_free_opaque(i(0))
	case "ghostty_free":
		m.Xghostty_free(i(0), i(1), i(2))
	case "ghostty_terminal_new":
		return uint32(m.Xghostty_terminal_new(i(0), i(1), i(2), i(3)))
	case "ghostty_terminal_free":
		m.Xghostty_terminal_free(i(0))
	case "ghostty_terminal_set":
		return uint32(m.Xghostty_terminal_set(i(0), i(1), i(2)))
	case "ghostty_terminal_get":
		return uint32(m.Xghostty_terminal_get(i(0), i(1), i(2)))
	case "ghostty_terminal_vt_write":
		m.Xghostty_terminal_vt_write(i(0), i(1), i(2))
	case "ghostty_terminal_resize":
		return uint32(m.Xghostty_terminal_resize(i(0), i(1), i(2), i(3), i(4)))
	case "ghostty_formatter_terminal_new":
		return uint32(m.Xghostty_formatter_terminal_new(i(0), i(1), i(2)))
	case "ghostty_formatter_set":
		return uint32(m.Xghostty_formatter_set(i(0), i(1), i(2)))
	case "ghostty_formatter_format_alloc":
		return uint32(m.Xghostty_formatter_format_alloc(i(0), i(1), i(2), i(3)))
	case "ghostty_formatter_free":
		m.Xghostty_formatter_free(i(0))
	case "ghostty_snapshot_encode_alloc":
		return uint32(m.Xghostty_snapshot_encode_alloc(i(0), i(1), i(2), i(3)))
	case "ghostty_snapshot_decoder_new_buf":
		return uint32(m.Xghostty_snapshot_decoder_new_buf(i(0), i(1), i(2), i(3)))
	case "ghostty_snapshot_decoder_decode":
		return uint32(m.Xghostty_snapshot_decoder_decode(i(0), i(1)))
	case "ghostty_snapshot_decoder_free":
		m.Xghostty_snapshot_decoder_free(i(0))
	default:
		panic("no translated call for " + name)
	}
	return 0
}
