// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Drawing with a 2D canvas, where WebGL 2 is not to be had or was lost. The
// canvas keeps what it drew: a frame paints only the rows it changed, and a
// row it moved is copied on the canvas, not painted again.

import { CLUSTER, F } from './draw-cells.js';
import { fontOf, shape } from './draw-glyphs.js';

export class Canvas2DBackend {
    constructor(canvas) {
        this.kind = 'canvas';
        this.canvas = canvas;
        const c = canvas.getContext('2d', { alpha: false });
        if (!c) throw new Error('draw-2d: no 2D context');
        this.c = c;
        this.cols = 0;
        this.rows = 0;
        this.m = null;
        this.styles = new Map();
        this.back = null; // a copy of the canvas, for moves that cross
        this.over = new Uint8Array(0); // rows with the cursor, selection or a link's line drawn in them
        this.drawn = false;
    }

    get lost() {
        return typeof this.c.isContextLost === 'function' && this.c.isContextLost();
    }

    layout(cols, rows, m) {
        this.cols = cols;
        this.rows = rows;
        this.m = m;
        this.fonts = [fontOf(m, false, false), fontOf(m, true, false), fontOf(m, false, true), fontOf(m, true, true)];
        const c = this.c;
        // A run of text keeps to the cells when each character is spaced to a cell.
        const gap = m.cw - m.advance;
        this.spaced = Math.abs(gap) < 0.01 || 'letterSpacing' in c;
        this.gap = Math.abs(gap) < 0.01 ? '0px' : `${gap}px`;
        this.over = new Uint8Array(rows);
        this.drawn = false;
        this.back = null;
    }

    color(v) {
        let s = this.styles.get(v);
        if (s === undefined) {
            if (this.styles.size > 4096) this.styles.clear();
            s = `#${(v & 0xffffff).toString(16).padStart(6, '0')}`;
            this.styles.set(v, s);
        }
        return s;
    }

    draw(cells, dirty, all, ov) {
        const c = this.c, rows = this.rows;
        if (this.lost) return false;
        if (!this.drawn) all = true;
        c.textBaseline = 'alphabetic';
        if ('letterSpacing' in c) c.letterSpacing = this.gap;
        if (!all) this.blit(cells, dirty);
        for (let y = 0; y < rows; y++) {
            if (all || dirty[y] !== 0) this.paintRow(cells, y, ov);
        }
        this.drawn = true;
        return true;
    }

    // blit copies the rows a frame moved and that hold nothing drawn over
    // them, and marks the others to be painted.
    blit(cells, dirty) {
        const { cw, ch } = this.m, W = this.cols * cw;
        const change = cells.change, src = cells.src;
        let groups = 0;
        for (let y = 0; y < this.rows; y++) {
            if (change[y] !== 2) continue;
            // Moved from under the cursor or a selection, or under one now: painted.
            if (this.over[src[y]] !== 0 || (dirty[y] & 2) !== 0) {
                dirty[y] = 4;
                continue;
            }
            groups++;
            while (y + 1 < this.rows && change[y + 1] === 2 && src[y + 1] === src[y] + 1 && this.over[src[y + 1]] === 0) y++;
        }
        if (groups === 0) return;
        let from = this.canvas;
        if (groups > 1) {
            // Each move reads the frame before: from a copy, when one could
            // read rows another wrote.
            if (this.back === null || this.back.width !== this.canvas.width || this.back.height !== this.canvas.height) {
                this.back = document.createElement('canvas');
                this.back.width = this.canvas.width;
                this.back.height = this.canvas.height;
            }
            const b = this.back.getContext('2d');
            b.drawImage(this.canvas, 0, 0);
            from = this.back;
        }
        for (let y = 0; y < this.rows; y++) {
            if (change[y] !== 2 || dirty[y] === 4) continue;
            let e = y;
            while (e + 1 < this.rows && change[e + 1] === 2 && dirty[e + 1] !== 4 && src[e + 1] === src[y] + (e + 1 - y)) e++;
            this.c.drawImage(from, 0, src[y] * ch, W, (e - y + 1) * ch, 0, y * ch, W, (e - y + 1) * ch);
            for (let k = y; k <= e; k++) dirty[k] = 0;
            y = e;
        }
    }

    paintRow(cells, y, ov) {
        const c = this.c, m = this.m, cols = this.cols, { cw, ch } = m;
        const top = y * ch, base = y * cols;
        const G = cells.glyph, FG = cells.fg, BG = cells.bg, FL = cells.flags, UL = cells.ul;
        const cur = ov.cursor;
        const curHere = cur.shape >= 0 && cur.y === y;
        // Backgrounds, a rectangle a run of one colour.
        for (let x = 0; x < cols;) {
            let bg = BG[base + x];
            if (curHere && cur.shape === 1 && x >= cur.x && x < cur.x + cur.w) bg = ov.cursorColor;
            let e = x + 1;
            while (e < cols && BG[base + e] === bg && !(curHere && cur.shape === 1 && e >= cur.x && e < cur.x + cur.w)) e++;
            c.fillStyle = this.color(bg);
            c.fillRect(x * cw, top, (e - x) * cw, ch);
            x = e;
        }
        // Text: runs of ASCII of one colour and font, each character spaced
        // to its cell; anything else a cell at a time.
        const baseline = top + m.baseline;
        let x = 0;
        while (x < cols) {
            const i = base + x, f = FL[i], g = G[i];
            const inCur = curHere && cur.shape === 1 && x >= cur.x && x < cur.x + cur.w;
            const fg = inCur ? ov.cursorText : FG[i];
            if (g === 0 || (f & (F.invisible | F.tail)) !== 0) {
                x++;
                continue;
            }
            const style = ((f & F.bold) !== 0 ? 1 : 0) | ((f & F.italic) !== 0 ? 2 : 0);
            if (g < 128 && this.spaced) {
                let e = x + 1, s = String.fromCharCode(g);
                for (; e < cols; e++) {
                    const j = base + e, h = G[j], fj = FL[j];
                    if (h >= 128 || (fj & (F.invisible | F.bold | F.italic)) !== (f & (F.invisible | F.bold | F.italic))) break;
                    if (FG[j] !== FG[i] || (curHere && cur.shape === 1 && e >= cur.x && e < cur.x + cur.w) || inCur) break;
                    s += h === 0 ? ' ' : String.fromCharCode(h);
                }
                c.fillStyle = this.color(fg);
                c.font = this.fonts[style];
                c.fillText(s.trimEnd(), x * cw, baseline);
                x = e;
                continue;
            }
            c.fillStyle = this.color(fg);
            const wide = (f & F.wide) !== 0;
            if ((f & F.custom) !== 0) {
                shape(c, g, x * cw, top, cw * (wide ? 2 : 1), ch);
            } else {
                c.font = this.fonts[style];
                const text = g >= CLUSTER ? cells.clusters[g - CLUSTER] : String.fromCodePoint(g);
                c.save();
                c.beginPath();
                c.rect(x * cw, top, cw * (wide ? 2 : 1), ch);
                c.clip();
                c.fillText(text, x * cw, baseline);
                c.restore();
            }
            x += wide ? 2 : 1;
        }
        // Lines.
        for (let x = 0; x < cols; x++) {
            const i = base + x, f = FL[i];
            let u = (f & F.ulMask) >> F.ulShift;
            // A program's link: dotted, until the pointer is on it.
            if (u === 0 && (f & F.link) !== 0) u = 4;
            const hover = base + x >= ov.hover0 && base + x < ov.hover1;
            if (u === 0 && (f & (F.strike | F.over)) === 0 && !hover) continue;
            const left = x * cw;
            if (u !== 0 || hover) {
                c.fillStyle = this.color(u !== 0 && !hover ? UL[i] : FG[i]);
                const t = m.line, uy = top + m.ulTop;
                if (hover) c.fillRect(left, uy, cw, t);
                else if (u === 2) {
                    c.fillRect(left, uy - t, cw, t);
                    c.fillRect(left, uy + t, cw, t);
                } else if (u === 4) {
                    for (let k = 0; k < cw; k += 2 * t) c.fillRect(left + k, uy, t, t);
                } else if (u === 5) {
                    c.fillRect(left, uy, Math.ceil(cw * 0.6), t);
                } else if (u === 3) {
                    const h = Math.floor(cw / 2);
                    c.fillRect(left, uy - (x & 1 ? 0 : t), h, t);
                    c.fillRect(left + h, uy + (x & 1 ? 0 : t) - t, cw - h, t);
                } else c.fillRect(left, uy, cw, t);
            }
            c.fillStyle = this.color(FG[i]);
            if (f & F.strike) c.fillRect(left, top + m.strikeTop, cw, m.line);
            if (f & F.over) c.fillRect(left, top, cw, m.line);
        }
        // What is drawn over the cells.
        let over = 0;
        if (curHere && cur.shape !== 1) {
            c.fillStyle = this.color(ov.cursorColor);
            const left = cur.x * cw, w = cw * cur.w, t = Math.max(m.line, Math.floor(cw / 8));
            if (cur.shape === 0) c.fillRect(left, top, t, ch);
            else if (cur.shape === 2) c.fillRect(left, top + ch - t, w, t);
            else {
                const l = m.line;
                c.fillRect(left, top, w, l);
                c.fillRect(left, top + ch - l, w, l);
                c.fillRect(left, top, l, ch);
                c.fillRect(left + w - l, top, l, ch);
            }
            over = 1;
        } else if (curHere) over = 1;
        const s0 = Math.max(ov.sel0, base), s1 = Math.min(ov.sel1, base + cols);
        if (s1 > s0) {
            c.globalAlpha = ov.selAlpha;
            c.fillStyle = this.color(ov.selColor);
            c.fillRect((s0 - base) * cw, top, (s1 - s0) * cw, ch);
            c.globalAlpha = 1;
            over = 1;
        }
        if (ov.hover1 > base && ov.hover0 < base + cols) over = 1;
        this.over[y] = over;
    }

    bytes() {
        return this.canvas.width * this.canvas.height * 4 * (this.back ? 2 : 1);
    }

    // Its pixels go now, not when collected: Safari kills a page whose canvases pass its bound.
    dispose() {
        if (this.back) this.back.width = this.back.height = 0;
        this.back = null;
        this.canvas.width = this.canvas.height = 0;
    }
}
