// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Drawing with the page's own text: a line of spans a row. The last way,
// for a browser that gives neither canvas, or whose canvases keep failing;
// it needs no context, so any number of terminals can have it.

import { CLUSTER, F } from './draw-cells.js';
import { shape } from './draw-glyphs.js';

export class DOMBackend {
    constructor(host) {
        this.kind = 'dom';
        this.host = host;
        const box = document.createElement('div');
        const s = box.style;
        s.position = 'absolute';
        s.left = '0';
        s.top = '0';
        s.overflow = 'hidden';
        s.whiteSpace = 'pre';
        s.userSelect = 'none';
        s.webkitUserSelect = 'none';
        s.fontKerning = 'none';
        s.fontVariantLigatures = 'none';
        this.box = box;
        this.lines = [];
        this.cursor = this.overlay('cursor');
        this.sel = [this.overlay('sel'), this.overlay('sel'), this.overlay('sel')];
        this.hover = this.overlay('hover');
        host.append(box);
        this.cols = 0;
        this.rows = 0;
        this.m = null;
        this.drawn = false;
    }

    get lost() {
        return false;
    }

    overlay() {
        const d = document.createElement('div');
        d.style.position = 'absolute';
        d.style.pointerEvents = 'none';
        d.hidden = true;
        return d;
    }

    layout(cols, rows, m) {
        this.cols = cols;
        this.rows = rows;
        this.m = m;
        const s = this.box.style, k = 1 / m.scale;
        s.width = `${cols * m.cw * k}px`;
        s.height = `${rows * m.ch * k}px`;
        s.font = `${m.px * k}px ${m.family}`;
        s.lineHeight = `${m.ch * k}px`;
        s.letterSpacing = `${(m.cw - m.advance) * k}px`;
        this.lines = [];
        const kids = [];
        for (let y = 0; y < rows; y++) {
            const l = document.createElement('div');
            l.style.position = 'absolute';
            l.style.left = '0';
            l.style.top = `${y * m.ch * k}px`;
            l.style.height = `${m.ch * k}px`;
            l.style.width = '100%';
            this.lines.push(l);
            kids.push(l);
        }
        this.box.replaceChildren(...kids, this.cursor, ...this.sel, this.hover);
        this.drawn = false;
    }

    draw(cells, dirty, all, ov) {
        if (!this.drawn) all = true;
        const m = this.m, k = 1 / m.scale;
        if (!all) {
            // Moved rows: their elements go where the rows went.
            const was = this.lines.slice(), used = new Set();
            for (let y = 0; y < this.rows; y++) {
                if (cells.change[y] !== 2) continue;
                let l = was[cells.src[y]];
                let copy = false;
                if (used.has(l)) {
                    l = l.cloneNode(false);
                    copy = true;
                }
                used.add(l);
                l.style.top = `${y * m.ch * k}px`;
                this.lines[y] = l;
                // A copy is painted anew: a canvas copied is blank.
                if (copy) dirty[y] = 1;
                else if (dirty[y] === 1) dirty[y] = 0;
            }
            for (let y = 0; y < this.rows; y++) {
                if (cells.change[y] === 2 || !used.has(this.lines[y])) continue;
                // A row whose element went elsewhere gets one of its own.
                const l = this.lines[y].cloneNode(false);
                l.style.top = `${y * m.ch * k}px`;
                this.lines[y] = l;
                dirty[y] = 1;
            }
            if (used.size > 0) this.box.replaceChildren(...this.lines, this.cursor, ...this.sel, this.hover);
        }
        for (let y = 0; y < this.rows; y++) if (all || (dirty[y] & 1) !== 0 || dirty[y] === 4) this.paintRow(cells, y);
        this.overlays(ov, cells);
        this.drawn = true;
        return true;
    }

    paintRow(cells, y) {
        const cols = this.cols, base = y * cols, m = this.m, k = 1 / m.scale;
        const G = cells.glyph, FG = cells.fg, BG = cells.bg, FL = cells.flags, UL = cells.ul;
        const out = [];
        const line = this.lines[y];
        let shaped = 0;
        const dbg = cells.reverse ? cells.theme.fg : cells.theme.bg;
        for (let x = 0; x < cols;) {
            const i = base + x, f = FL[i];
            if ((f & F.custom) !== 0 && (f & F.invisible) === 0) {
                // Box drawing and blocks: drawn from shapes on a small canvas,
                // so they join their neighbours as the canvas renderers' do.
                let e = x;
                while (e < cols && (FL[base + e] & F.custom) !== 0 && FG[base + e] === FG[i] && BG[base + e] === BG[i]) e += FL[base + e] & F.wide ? 2 : 1;
                e = Math.min(e, cols);
                // In the text's flow, blanks hold the place; the canvas sits
                // on the grid itself, where the text's spacing cannot move it.
                const gap = document.createElement('span');
                gap.textContent = ' '.repeat(e - x);
                out.push(gap, this.shapes(cells, base, x, e, line, shaped++));
                x = e;
                continue;
            }
            const wide = (f & F.wide) !== 0;
            let e = x + (wide ? 2 : 1);
            if (!wide) {
                while (e < cols && FG[base + e] === FG[i] && BG[base + e] === BG[i] && UL[base + e] === UL[i] &&
                    FL[base + e] === f && G[base + e] < CLUSTER && (FL[base + e] & (F.wide | F.tail)) === 0) e++;
            }
            let text = '';
            for (let j = x; j < e; j++) {
                if ((FL[base + j] & F.tail) !== 0) continue;
                const g = G[base + j];
                text += g === 0 || (FL[base + j] & F.invisible) !== 0 ? ' ' : g >= CLUSTER ? cells.clusters[g - CLUSTER] : String.fromCodePoint(g);
            }
            const s = document.createElement('span');
            s.textContent = text;
            const st = s.style;
            st.color = hex(FG[i]);
            if (BG[i] !== dbg) st.backgroundColor = hex(BG[i]);
            if (f & F.bold) st.fontWeight = 'bold';
            if (f & F.italic) st.fontStyle = 'italic';
            const deco = [];
            let u = (f & F.ulMask) >> F.ulShift;
            // A program's link: dotted, until the pointer is on it.
            if (u === 0 && (f & F.link) !== 0) u = 4;
            if (u) deco.push('underline');
            if (f & F.strike) deco.push('line-through');
            if (f & F.over) deco.push('overline');
            if (deco.length) {
                st.textDecorationLine = deco.join(' ');
                if (u) {
                    st.textDecorationStyle = ['solid', 'solid', 'double', 'wavy', 'dotted', 'dashed'][u];
                    st.textDecorationColor = hex(UL[i]);
                }
            }
            if (wide) {
                st.display = 'inline-block';
                st.width = `${2 * m.cw * k}px`;
                st.letterSpacing = '0';
                st.overflow = 'hidden';
                st.verticalAlign = 'top';
                st.textAlign = 'center';
            }
            out.push(s);
            x = e;
        }
        // The row's canvases of shapes it no longer has give their pixels back now: Safari counts
        // a canvas's memory against the page until it is collected, and kills a page past its
        // bound.
        const pool = line._shapes;
        if (pool) {
            for (let i = shaped; i < pool.length; i++) pool[i].width = pool[i].height = 0;
            pool.length = shaped;
        }
        line.replaceChildren(...out);
    }

    // shapes is the canvas of a run of shapes, the row's n-th: a row keeps its canvases, and one
    // whose run is the same as when it was drawn (a status bar, a border, a bar that did not
    // move) is not drawn again. A program repainting its whole screen sixty times a second then
    // costs no canvas made, drawn and let go per run.
    shapes(cells, base, x0, x1, line, n) {
        const m = this.m, k = 1 / m.scale;
        const pool = (line._shapes ??= []);
        let c = pool[n];
        if (c === undefined) {
            c = document.createElement('canvas');
            c.style.position = 'absolute';
            c.style.top = '0';
            pool[n] = c;
        }
        let key = `${x0} ${x1} ${m.cw} ${m.ch} ${cells.fg[base + x0]} ${cells.bg[base + x0]}`;
        for (let x = x0; x < x1; x++) key += ` ${cells.glyph[base + x]}`;
        if (c._key === key) return c;
        c._key = key;
        const w = (x1 - x0) * m.cw;
        if (c.width !== w || c.height !== m.ch) {
            c.width = w;
            c.height = m.ch;
        }
        const st = c.style;
        st.left = `${x0 * m.cw * k}px`;
        st.width = `${w * k}px`;
        st.height = `${m.ch * k}px`;
        const g = c.getContext('2d');
        if (g) {
            g.clearRect(0, 0, c.width, c.height);
            g.fillStyle = hex(cells.bg[base + x0]);
            g.fillRect(0, 0, c.width, c.height);
            g.fillStyle = hex(cells.fg[base + x0]);
            for (let x = x0; x < x1; x++) {
                const f = cells.flags[base + x];
                if (f & F.tail) continue;
                shape(g, cells.glyph[base + x], (x - x0) * m.cw, 0, m.cw * (f & F.wide ? 2 : 1), m.ch);
            }
        }
        return c;
    }

    overlays(ov, cells) {
        const m = this.m, k = 1 / m.scale, cols = this.cols;
        const c = ov.cursor, cs = this.cursor.style;
        this.cursor.hidden = c.shape < 0;
        if (c.shape >= 0) {
            const t = Math.max(m.line, Math.floor(m.cw / 8)) * k;
            cs.left = `${c.x * m.cw * k}px`;
            cs.top = `${c.y * m.ch * k}px`;
            cs.width = c.shape === 0 ? `${t}px` : `${c.w * m.cw * k}px`;
            cs.height = c.shape === 2 ? `${t}px` : `${m.ch * k}px`;
            if (c.shape === 2) cs.top = `${((c.y + 1) * m.ch) * k - t}px`;
            cs.boxSizing = 'border-box';
            cs.background = c.shape === 1 ? hex(ov.cursorColor) : c.shape === 3 ? 'transparent' : hex(ov.cursorColor);
            cs.border = c.shape === 3 ? `${m.line * k}px solid ${hex(ov.cursorColor)}` : '0';
            cs.mixBlendMode = c.shape === 1 ? 'difference' : 'normal';
        }
        // A selection is at most three rectangles: its first row, the rows
        // between, its last row.
        const rects = [];
        if (ov.sel1 > ov.sel0) {
            const y0 = Math.floor(ov.sel0 / cols), x0 = ov.sel0 % cols, y1 = Math.floor((ov.sel1 - 1) / cols), x1 = ((ov.sel1 - 1) % cols) + 1;
            if (y0 === y1) rects.push([x0, y0, x1 - x0, 1]);
            else {
                rects.push([x0, y0, cols - x0, 1]);
                if (y1 > y0 + 1) rects.push([0, y0 + 1, cols, y1 - y0 - 1]);
                rects.push([0, y1, x1, 1]);
            }
        }
        for (let i = 0; i < 3; i++) {
            const d = this.sel[i], r = rects[i];
            d.hidden = !r;
            if (!r) continue;
            Object.assign(d.style, {
                left: `${r[0] * m.cw * k}px`, top: `${r[1] * m.ch * k}px`, width: `${r[2] * m.cw * k}px`, height: `${r[3] * m.ch * k}px`,
                background: hex(ov.selColor), opacity: String(ov.selAlpha),
            });
        }
        this.hover.hidden = !(ov.hover1 > ov.hover0);
        if (ov.hover1 > ov.hover0) {
            const y = Math.floor(ov.hover0 / cols), x0 = ov.hover0 % cols, x1 = Math.min(cols, x0 + ov.hover1 - ov.hover0);
            Object.assign(this.hover.style, {
                left: `${x0 * m.cw * k}px`, top: `${(y * m.ch + m.ulTop) * k}px`, width: `${(x1 - x0) * m.cw * k}px`,
                height: `${m.line * k}px`, background: hex(cells.fg[ov.hover0]),
            });
        }
    }

    bytes() {
        return 0;
    }

    dispose() {
        for (const c of this.box.querySelectorAll('canvas')) c.width = c.height = 0;
        this.box.remove();
    }
}

const hex = (c) => `#${(c & 0xffffff).toString(16).padStart(6, '0')}`;
