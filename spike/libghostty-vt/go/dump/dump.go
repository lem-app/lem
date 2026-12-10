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

// Package dump is the THROWAWAY SPIKE's common screen dump: the cgo
// program and the xterm.js script (xterm/dump.mjs) write the same JSON, and
// Compare reports cell differences.
package dump

import (
	"fmt"
	"sort"
	"strings"
)

type Cell struct {
	Text string `json:"t"`
	W    int    `json:"w"`
	Fg   string `json:"fg,omitempty"`
	Bg   string `json:"bg,omitempty"`
	Fl   string `json:"fl,omitempty"`
}

type Row struct {
	Cont  bool   `json:"cont,omitempty"` // continues the row above (soft wrap)
	Cells []Cell `json:"cells"`
}

// Trim drops trailing blank cells with no background.
func (r *Row) Trim() {
	for len(r.Cells) > 0 {
		c := r.Cells[len(r.Cells)-1]
		if (c.Text == " " || c.Text == "") && c.Bg == "" && !strings.ContainsAny(c.Fl, "ru") {
			r.Cells = r.Cells[:len(r.Cells)-1]
			continue
		}
		break
	}
}

type State struct {
	Cols          int             `json:"cols"`
	Rows          int             `json:"rows"`
	Active        string          `json:"active"`
	CursorX       int             `json:"cursorX"`
	CursorY       int             `json:"cursorY"`
	CursorVisible bool            `json:"cursorVisible"`
	Modes         map[string]bool `json:"modes"`
	ActiveRows    []Row           `json:"activeRows"`
	PrimaryRows   []Row           `json:"primaryRows,omitempty"` // when the alternate screen is active
}

func (c Cell) String() string { return fmt.Sprintf("%q/w%d/fg=%s/bg=%s/%s", c.Text, c.W, c.Fg, c.Bg, c.Fl) }

// Compare lists the differences between a (the reference) and b.
// Trailing empty rows are ignored; rows are aligned from the bottom
// (the screen), so a different amount of scrollback shows as missing rows.
func Compare(a, b State, max int) (diffs []string, stats map[string]int) {
	stats = map[string]int{}
	add := func(kind, s string) {
		stats[kind]++
		if len(diffs) < max {
			diffs = append(diffs, kind+": "+s)
		}
	}
	if a.Active != b.Active {
		add("active-screen", a.Active+" vs "+b.Active)
	}
	if a.CursorX != b.CursorX || a.CursorY != b.CursorY {
		add("cursor", fmt.Sprintf("(%d,%d) vs (%d,%d)", a.CursorX, a.CursorY, b.CursorX, b.CursorY))
	}
	if a.CursorVisible != b.CursorVisible {
		add("cursor-visible", fmt.Sprintf("%v vs %v", a.CursorVisible, b.CursorVisible))
	}
	var keys []string
	for k := range a.Modes {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if bv, ok := b.Modes[k]; ok && bv != a.Modes[k] {
			add("mode", fmt.Sprintf("%s %v vs %v", k, a.Modes[k], bv))
		}
	}
	cmpRows("active", a.ActiveRows, b.ActiveRows, a.Rows, add, stats)
	if len(a.PrimaryRows) > 0 || len(b.PrimaryRows) > 0 {
		cmpRows("primary", a.PrimaryRows, b.PrimaryRows, a.Rows, add, stats)
	}
	return diffs, stats
}

func cmpRows(name string, a, b []Row, screenRows int, add func(string, string), stats map[string]int) {
	stats[name+"-rows-ref"] = len(a)
	stats[name+"-rows-got"] = len(b)
	// Align on the bottom of the screen: the last screenRows rows are the
	// screen in both; scrollback lines up above it.
	n := max(len(a), len(b))
	for i := 1; i <= n; i++ {
		ia, ib := len(a)-i, len(b)-i
		var ra, rb Row
		if ia >= 0 {
			ra = a[ia]
		}
		if ib >= 0 {
			rb = b[ib]
		}
		if ia < 0 || ib < 0 {
			if len(ra.Cells) > 0 || len(rb.Cells) > 0 {
				add(name+"-row-missing", fmt.Sprintf("row -%d: ref has %d cells, got %d", i, len(ra.Cells), len(rb.Cells)))
			}
			continue
		}
		stats[name+"-rows-compared"]++
		if ra.Cont != rb.Cont {
			add(name+"-wrap-flag", fmt.Sprintf("row -%d: cont %v vs %v", i, ra.Cont, rb.Cont))
		}
		m := max(len(ra.Cells), len(rb.Cells))
		for x := 0; x < m; x++ {
			var ca, cb Cell
			if x < len(ra.Cells) {
				ca = ra.Cells[x]
			} else {
				ca = Cell{Text: " ", W: 1}
			}
			if x < len(rb.Cells) {
				cb = rb.Cells[x]
			} else {
				cb = Cell{Text: " ", W: 1}
			}
			stats[name+"-cells-compared"]++
			if ca != cb {
				kind := "cell"
				switch {
				case ca.Text != cb.Text || ca.W != cb.W:
					kind = "cell-text"
				case ca.Fg != cb.Fg || ca.Bg != cb.Bg:
					kind = "cell-color"
				default:
					kind = "cell-attr"
				}
				add(name+"-"+kind, fmt.Sprintf("row -%d col %d: %v vs %v", i, x, ca, cb))
			}
		}
	}
}
