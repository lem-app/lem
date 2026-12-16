// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// checkCells holds the renderer's cells (draw-cells.js) to the decoder's own
// reading of the view (rows.js cells()), cell by cell: the characters, the
// widths, the attributes, the link, and the colours the theme gives the
// style. It returns the first difference, or null.

import { cells as decoderCells, Modes } from '../rows.js';
import { F } from '../draw-cells.js';

export function checkCells(view, cells) {
    const th = cells.theme, pal = th.palette;
    const reverse = (view.modes & Modes.reverse) !== 0;
    const dfg = reverse ? th.bg : th.fg, dbg = reverse ? th.fg : th.bg;
    const color = (c, bold) => {
        if (c === null) return null;
        if (c.tag === 1) return pal[bold && th.boldBright && c.r < 8 ? c.r + 8 : c.r];
        return (c.r << 16) | (c.g << 8) | c.b;
    };
    if (cells.cols !== view.cols || cells.rows !== view.rows) return `size ${cells.cols}x${cells.rows}, view ${view.cols}x${view.rows}`;
    for (let y = 0; y < view.rows; y++) {
        const line = view.lines[y];
        if ((cells.rowFlags[y] & 3) !== (line.flags & 3)) return `row ${y}: flags ${cells.rowFlags[y]}, view ${line.flags}`;
        const want = decoderCells(line, view.cols);
        for (let x = 0; x < view.cols; x++) {
            const c = want[x], i = y * view.cols + x;
            const at = `row ${y} column ${x}`;
            const text = c.wide === 2 ? '' : c.text === '' ? ' ' : c.text;
            if (cells.text(i) !== text) return `${at}: ${JSON.stringify(cells.text(i))}, view ${JSON.stringify(text)}`;
            const f = cells.flags[i];
            const wide = (f & F.wide ? 1 : 0) | (f & F.tail ? 2 : 0) | (f & F.head ? 3 : 0);
            if (wide !== c.wide) return `${at}: width ${wide}, view ${c.wide}`;
            const a = c.style.attrs;
            const bold = (a & 1) !== 0;
            let fg = color(c.style.fg, bold) ?? dfg, bg = color(c.style.bg, false) ?? dbg;
            if (a & 16) [fg, bg] = [bg, fg];
            if (a & 4) {
                const mix = (s) => Math.round(((fg >> s) & 255) * 0.5 + ((bg >> s) & 255) * 0.5) << s;
                fg = mix(16) | mix(8) | mix(0);
            }
            const ul = color(c.style.ul, false) ?? fg;
            if (cells.fg[i] !== fg) return `${at}: fg ${cells.fg[i].toString(16)}, want ${fg.toString(16)}`;
            if (cells.bg[i] !== bg) return `${at}: bg ${cells.bg[i].toString(16)}, want ${bg.toString(16)}`;
            if (cells.ul[i] !== ul) return `${at}: underline colour ${cells.ul[i].toString(16)}, want ${ul.toString(16)}`;
            const bits = [[1, F.bold], [2, F.italic], [8, F.blink], [32, F.invisible], [64, F.strike], [128, F.over]];
            for (const [ab, fb] of bits) if (((a & ab) !== 0) !== ((f & fb) !== 0)) return `${at}: attribute ${ab}`;
            if (((f & F.ulMask) >> F.ulShift) !== ((a >> 8) & 7)) return `${at}: underline ${(f & F.ulMask) >> F.ulShift}, view ${(a >> 8) & 7}`;
            const link = cells.link[i] ? cells.links[cells.link[i]] : '';
            if (link !== c.link) return `${at}: link ${JSON.stringify(link)}, view ${JSON.stringify(c.link)}`;
        }
    }
    return null;
}
