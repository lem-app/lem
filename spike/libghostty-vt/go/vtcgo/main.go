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

// Command vtcgo is a THROWAWAY SPIKE: libghostty-vt linked through cgo
// (go.mitchellh.com/libghostty). It feeds a recorded session, writes a VT
// snapshot, restores it into a fresh terminal, dumps both cell by cell, and
// measures throughput and memory.
//
//	vtcgo snap REC COLS ROWS OUTPREFIX
//	vtcgo dump IN COLS ROWS OUT.json
//	vtcgo bench FILE MB
//	vtcgo mem REC N
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	gt "go.mitchellh.com/libghostty"
	"lem.spike/libghosttyvt/dump"
)

// The engine links net/http and crypto/tls; so does this, so the darwin
// cgo link is as demanding as the engine's (Security framework).
var _ = http.DefaultClient

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func atoi(s string) int { n, err := strconv.Atoi(s); must(err); return n }

func newTerm(cols, rows int) *gt.Terminal {
	t, err := gt.NewTerminal(gt.WithSize(uint16(cols), uint16(rows)), gt.WithMaxScrollbackLines(10000),
		// The library default is 10,000 BYTES (one page): lift it so the
		// line limit is the one that applies.
		gt.WithMaxScrollbackBytes(^uint(0)))
	must(err)
	return t
}

var modeList = []struct {
	name string
	m    gt.Mode
}{
	{"decckm_1", gt.ModeCursorKeys}, {"origin_6", gt.ModeOrigin}, {"wrap_7", gt.ModeWraparound},
	{"cursor_visible_25", gt.ModeCursorVisible}, {"mouse_x10_9", gt.ModeMouseEventX10},
	{"mouse_1000", gt.ModeMouseEventNormal}, {"mouse_1002", gt.ModeMouseEventButton},
	{"mouse_1003", gt.ModeMouseEventAny}, {"mouse_sgr_1006", gt.ModeMouseFormatSGR},
	{"alt_1049", gt.ModeAltScreenSaveCursorClearEnter}, {"alt_1047", gt.ModeAltScreen},
	{"bracketed_paste_2004", gt.ModeBracketedPaste},
}

func colorStr(c gt.StyleColor) string {
	switch c.Tag {
	case gt.StyleColorPalette:
		return "p" + strconv.Itoa(int(c.Palette))
	case gt.StyleColorRGB:
		return fmt.Sprintf("#%02x%02x%02x", c.RGB.R, c.RGB.G, c.RGB.B)
	}
	return ""
}

// rows dumps every row of the active screen, scrollback first.
func rows(t *gt.Terminal) []dump.Row {
	cols, _ := t.Cols()
	nrows, _ := t.Rows()
	sb, _ := t.ScrollbackRows()
	total := int(sb) + int(nrows)
	out := make([]dump.Row, 0, total)
	for y := 0; y < total; y++ {
		var r dump.Row
		for x := 0; x < int(cols); x++ {
			ref, err := t.GridRef(gt.Point{Tag: gt.PointTagScreen, X: uint16(x), Y: uint32(y)})
			must(err)
			if x == 0 {
				row, err := ref.Row()
				must(err)
				r.Cont, _ = row.WrapContinuation()
			}
			cell, err := ref.Cell()
			must(err)
			wide, _ := cell.Wide()
			if wide == gt.CellWideSpacerTail || wide == gt.CellWideSpacerHead {
				continue
			}
			text := " "
			if has, _ := cell.HasText(); has {
				cps, err := ref.Graphemes()
				must(err)
				var sb strings.Builder
				for _, cp := range cps {
					sb.WriteRune(rune(cp))
				}
				text = sb.String()
			}
			w := 1
			if wide == gt.CellWideWide {
				w = 2
			}
			var fg, bg, fl string
			tag, _ := cell.ContentTag()
			switch tag {
			case gt.CellContentBgColorPalette:
				p, _ := cell.ColorPalette()
				bg = "p" + strconv.Itoa(int(p))
			case gt.CellContentBgColorRGB:
				c, _ := cell.ColorRGB()
				bg = fmt.Sprintf("#%02x%02x%02x", c.R, c.G, c.B)
			default:
				st, err := ref.Style()
				must(err)
				fg, bg = colorStr(st.FgColor()), colorStr(st.BgColor())
				for _, f := range []struct {
					on bool
					c  string
				}{{st.Bold(), "b"}, {st.Faint(), "d"}, {st.Italic(), "i"}, {st.Underline() != 0, "u"},
					{st.Blink(), "k"}, {st.Inverse(), "r"}, {st.Invisible(), "h"}, {st.Strikethrough(), "s"}} {
					if f.on {
						fl += f.c
					}
				}
			}
			r.Cells = append(r.Cells, dump.Cell{Text: text, W: w, Fg: fg, Bg: bg, Fl: fl})
		}
		r.Trim()
		out = append(out, r)
	}
	return out
}

// clonePrimary returns a copy of t (via the binary snapshot) switched to
// the primary screen, to read the primary screen while a program holds the
// alternate one.
func clonePrimary(t *gt.Terminal) *gt.Terminal {
	b, err := t.Snapshot()
	must(err)
	d, err := gt.NewSnapshotDecoderBytes(b)
	must(err)
	c, err := d.Decode()
	must(err)
	d.Close()
	c.VTWrite([]byte("\x1b[?1047l"))
	return c
}

func state(t *gt.Terminal) dump.State {
	s := dump.State{Modes: map[string]bool{}}
	c, _ := t.Cols()
	r, _ := t.Rows()
	s.Cols, s.Rows = int(c), int(r)
	scr, _ := t.ActiveScreen()
	s.Active = "primary"
	if scr == gt.ScreenAlternate {
		s.Active = "alternate"
	}
	x, _ := t.CursorX()
	y, _ := t.CursorY()
	s.CursorX, s.CursorY = int(x), int(y)
	s.CursorVisible, _ = t.CursorVisible()
	for _, m := range modeList {
		s.Modes[m.name], _ = t.Mode(m.m)
	}
	s.ActiveRows = rows(t)
	if scr == gt.ScreenAlternate {
		p := clonePrimary(t)
		s.PrimaryRows = rows(p)
		p.Close()
	}
	return s
}

func format(t *gt.Terminal, extras gt.FormatterExtras) []byte {
	f, err := gt.NewFormatter(t, gt.WithFormatterFormat(gt.FormatterFormatVT),
		gt.WithFormatterUnwrap(true), gt.WithFormatterTrim(false), gt.WithFormatterExtras(extras))
	must(err)
	defer f.Close()
	b, err := f.Format()
	must(err)
	return b
}

// snapshotVT is the attach snapshot: the formatter's VT output. While a
// program holds the alternate screen, the formatter only sees that screen,
// so the primary screen (and all scrollback) is formatted from a clone
// first, then 1049h, then the alternate screen with every extra.
func snapshotVT(t *gt.Terminal) []byte {
	scr, _ := t.ActiveScreen()
	if scr != gt.ScreenAlternate {
		return format(t, gt.FormatterExtrasAll)
	}
	p := clonePrimary(t)
	defer p.Close()
	var b bytes.Buffer
	b.Write(format(p, gt.FormatterExtrasDefault|gt.FormatterExtraCursor))
	b.WriteString("\x1b[?1049h")
	b.Write(format(t, gt.FormatterExtrasAll))
	return b.Bytes()
}

func writeJSON(path string, v any) {
	b, err := json.Marshal(v)
	must(err)
	must(os.WriteFile(path, b, 0o644))
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: vtcgo snap|dump|bench|mem ...")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "snap":
		rec, err := os.ReadFile(os.Args[2])
		must(err)
		cols, rws, pre := atoi(os.Args[3]), atoi(os.Args[4]), os.Args[5]
		t := newTerm(cols, rws)
		t.VTWrite(rec)
		writeJSON(pre+".orig.json", state(t))

		t0 := time.Now()
		snap := snapshotVT(t)
		dt := time.Since(t0)
		must(os.WriteFile(pre+".snap.vt", snap, 0o644))

		r := newTerm(cols, rws)
		r.VTWrite(snap)
		writeJSON(pre+".ghostty.json", state(r))

		// Idempotence: format the restored terminal and compare bytes.
		same := bytes.Equal(snapshotVT(r), snap)

		// The binary snapshot, for persistence across engine restarts.
		t1 := time.Now()
		bin, err := t.Snapshot()
		must(err)
		dtb := time.Since(t1)
		d, err := gt.NewSnapshotDecoderBytes(bin)
		must(err)
		bt, err := d.Decode()
		must(err)
		writeJSON(pre+".binary.json", state(bt))
		sbr, _ := t.ScrollbackRows()
		fmt.Printf("snap %s: rec=%d B, scrollback_rows=%d, vt_snapshot=%d B in %v, reformat_identical=%v, binary_snapshot=%d B in %v\n",
			pre, len(rec), sbr, len(snap), dt, same, len(bin), dtb)

	case "dump":
		in, err := os.ReadFile(os.Args[2])
		must(err)
		t := newTerm(atoi(os.Args[3]), atoi(os.Args[4]))
		t.VTWrite(in)
		writeJSON(os.Args[5], state(t))

	case "bench":
		data, err := os.ReadFile(os.Args[2])
		must(err)
		mb := atoi(os.Args[3])
		// Baseline: copy the bytes into a 64 KiB ring, as a relay does.
		ring := make([]byte, 64<<10)
		n := 0
		t0 := time.Now()
		for n < mb<<20 {
			for off := 0; off < len(data); off += 32 << 10 {
				end := min(off+32<<10, len(data))
				copy(ring, data[off:end])
				n += end - off
			}
		}
		base := time.Since(t0)
		t := newTerm(120, 40)
		n = 0
		t0 = time.Now()
		for n < mb<<20 {
			for off := 0; off < len(data); off += 32 << 10 { // 32 KiB writes, like PTY reads
				end := min(off+32<<10, len(data))
				t.VTWrite(data[off:end])
				n += end - off
			}
		}
		el := time.Since(t0)
		fmt.Printf("bench cgo %s: %d MiB, parse %.1f MB/s, baseline copy %.0f MB/s\n", os.Args[2], n>>20,
			float64(n)/1e6/el.Seconds(), float64(n)/1e6/base.Seconds())

	case "mem":
		rec, err := os.ReadFile(os.Args[2])
		must(err)
		count := atoi(os.Args[3])
		var ts []*gt.Terminal
		rss0 := rssKiB()
		for i := 0; i < count; i++ {
			t := newTerm(120, 40)
			// Fill until 10,000 scrollback lines.
			for k := 0; k < 100; k++ { // bounded: stops at 10,000 rows
				t.VTWrite(rec)
				if sb, _ := t.ScrollbackRows(); sb >= 10000 {
					break
				}
			}
			ts = append(ts, t)
		}
		runtime.GC()
		rss1 := rssKiB()
		mu, err := ts[0].MemoryUsage()
		must(err)
		sb, _ := ts[0].ScrollbackRows()
		fmt.Printf("mem cgo %s: %d terminals, scrollback_rows=%d, lib resident=%d KiB/terminal (pages=%d), process RSS delta=%d KiB/terminal, compression_supported=%v\n",
			os.Args[2], count, sb, mu.Total().ResidentBytes>>10, mu.Total().Pages, (rss1-rss0)/int64(count), mu.CompressionSupported)
		res, err := ts[0].Compress(gt.TerminalCompressionFull)
		if err == nil {
			mu2, _ := ts[0].MemoryUsage()
			fmt.Printf("mem cgo after Compress: resident=%d KiB (result %+v)\n", mu2.Total().ResidentBytes>>10, res)
		} else {
			fmt.Printf("mem cgo Compress: %v\n", err)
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

var _ = io.Discard
