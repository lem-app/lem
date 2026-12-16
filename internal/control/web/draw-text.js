// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The screen's text, read from the cells: what a selection holds, words and
// lines to select, links, and the text a screen reader is given. Copying
// takes only what the person selected; nothing a program sends reaches the
// clipboard from here.

import { F } from './draw-cells.js';
import { RowFlags } from './rows.js';

// Characters that end a word for a double click: xterm.js's own.
const SEPARATORS = ' ()[]{}\',"`';
// A bare address in the text, as xterm.js's web links addon finds one.
const URL_RE = /https?:\/\/[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~[\]`()<>]/g;

// A Selection is two cells, where it began and where it is now; its range
// takes in both, and the whole of a wide character at either end.
export class Selection {
    constructor() {
        this.a = null;
        this.b = null;
    }

    get empty() {
        return this.a === null;
    }

    clear() {
        this.a = this.b = null;
    }

    set(ax, ay, bx, by) {
        this.a = { x: ax, y: ay };
        this.b = { x: bx, y: by };
    }

    // range is the selection as [first, past last] of y * cols + x, or
    // [-1, -1]; also left in this.s0 and this.s1, for a caller that would
    // rather not have an array made.
    range(cells) {
        this.bounds(cells);
        return [this.s0, this.s1];
    }

    bounds(cells) {
        this.s0 = this.s1 = -1;
        if (this.a === null) return;
        const cols = cells.cols;
        let s = this.a.y * cols + this.a.x, e = this.b.y * cols + this.b.x;
        if (s > e) {
            const t = s;
            s = e;
            e = t;
        }
        if (cells.flags[s] & F.tail) s--;
        if (cells.flags[e] & F.wide) e++;
        this.s0 = Math.max(0, s);
        this.s1 = Math.min(cols * cells.rows, e + 1);
    }

    // text is what the selection holds: rows a line wrapped across are
    // joined, and each line loses the blanks at its end.
    text(cells) {
        const [s, e] = this.range(cells);
        return s < 0 ? '' : textOf(cells, s, e);
    }

    // moved follows a frame's moves: a selection whose rows all moved by
    // one distance goes with them. One a frame wrote into in place stays where
    // it is, over what is there now, as xterm.js's does: a copy key pressed
    // then still copies, and is not sent to the program as its own key. One
    // whose rows moved elsewhere or left is gone.
    moved(cells) {
        if (this.a === null) return false;
        const [s, e] = this.range(cells);
        const rows = cells.rows, cols = cells.cols;
        const y0 = Math.floor(s / cols), y1 = Math.floor((e - 1) / cols);
        let touched = false;
        for (let y = y0; y <= y1 && !touched; y++) touched = cells.change[y] !== 0;
        if (!touched) return false;
        let d = null;
        for (let t = 0; t < rows && d === null; t++) if (cells.change[t] === 2 && cells.src[t] === y0) d = t - y0;
        if (d === null) {
            let moves = false;
            for (let t = 0; t < rows && !moves; t++) moves = cells.change[t] === 2;
            return moves ? this.drop() : false;
        }
        for (let y = y0; y <= y1; y++) {
            const t = y + d;
            if (t < 0 || t >= rows || cells.change[t] !== 2 || cells.src[t] !== y) return this.drop();
        }
        this.a.y += d;
        this.b.y += d;
        return true;
    }

    drop() {
        this.clear();
        return true;
    }
}

export function textOf(cells, s, e) {
    const cols = cells.cols;
    const y0 = Math.floor(s / cols), y1 = Math.floor((e - 1) / cols);
    let out = '';
    for (let y = y0; y <= y1; y++) {
        const x0 = y === y0 ? s % cols : 0, x1 = y === y1 ? e - y * cols : cols;
        const t = cells.rowText(y, x0, x1);
        const wrapped = (cells.rowFlags[y] & RowFlags.wrapped) !== 0;
        if (y < y1 && wrapped) out += t;
        else out += t.replace(/[  ]+$/, '') + (y < y1 ? '\n' : '');
    }
    return out;
}

// wordAt is the cells of the word at x, y as [x0, x1] (x1 included).
export function wordAt(cells, x, y) {
    const cols = cells.cols, base = y * cols;
    const sep = (i) => SEPARATORS.includes(cells.text(base + i)) && (cells.flags[base + i] & F.tail) === 0;
    if (cells.flags[base + x] & F.tail) x--;
    const blank = sep(x);
    let x0 = x, x1 = x;
    while (x0 > 0 && sep(x0 - 1) === blank) x0--;
    while (x1 < cols - 1 && sep(x1 + 1) === blank) x1++;
    return [x0, x1];
}

// lineAt is the rows of the line the program wrote that holds row y.
export function lineAt(cells, y) {
    let y0 = y, y1 = y;
    while (y0 > 0 && (cells.rowFlags[y0 - 1] & RowFlags.wrapped) !== 0) y0--;
    while (y1 < cells.rows - 1 && (cells.rowFlags[y1] & RowFlags.wrapped) !== 0) y1++;
    return [y0, y1];
}

// linkAt is the link at a cell: an OSC 8 link the program gave, else an
// address in the line's text; {uri, start, end} by y * cols + x, or null.
export function linkAt(cells, x, y) {
    const cols = cells.cols, i = y * cols + x;
    const id = cells.link[i];
    if (id !== 0 && (cells.flags[i] & F.link) !== 0) {
        let s = i, e = i + 1;
        while (s > 0 && cells.link[s - 1] === id) s--;
        while (e < cols * cells.rows && cells.link[e] === id) e++;
        return { uri: cells.links[id], start: s, end: e };
    }
    const [y0, y1] = lineAt(cells, y);
    // The line's text, and for each piece of it the cell it came from.
    let text = '';
    const at = [];
    for (let r = y0; r <= y1; r++) {
        for (let c = 0; c < cols; c++) {
            const t = cells.text(r * cols + c);
            for (let k = 0; k < t.length; k++) at.push(r * cols + c);
            text += t;
        }
    }
    URL_RE.lastIndex = 0;
    for (let m; (m = URL_RE.exec(text)) !== null;) {
        const s = at[m.index], e = at[m.index + m[0].length - 1] + 1;
        if (i >= s && i < e) return { uri: m[0], start: s, end: e };
    }
    return null;
}

// A Mirror is the screen as text in the page, for screen readers: a line an
// element, brought up to date at most a few times a second, and a polite
// live region that reads out the lines that changed.
export class Mirror {
    constructor(parent) {
        const box = document.createElement('div');
        box.setAttribute('role', 'document');
        box.setAttribute('aria-roledescription', 'terminal');
        box.setAttribute('aria-label', 'Terminal');
        hide(box);
        const live = document.createElement('div');
        live.setAttribute('aria-live', 'polite');
        live.setAttribute('aria-atomic', 'false');
        hide(live);
        parent.append(box, live);
        this.box = box;
        this.live = live;
        this.rows = [];
        this.stale = new Uint8Array(0);
        this.said = new Uint8Array(0);
        this.timer = 0;
        this.cells = null;
        this.flushCb = () => this.flush();
    }

    // mark notes the rows a frame changed; the text follows a moment later.
    mark(cells, all) {
        this.cells = cells;
        if (this.stale.length !== cells.rows) {
            this.stale = new Uint8Array(cells.rows);
            this.said = new Uint8Array(cells.rows);
            all = true;
        }
        for (let y = 0; y < cells.rows; y++) {
            if (all || cells.change[y] !== 0) this.stale[y] = 1;
            if (!all && cells.change[y] === 1) this.said[y] = 1;
        }
        // A new size is read out at once: what the screen holds is another thing then.
        if (this.rows.length !== cells.rows) {
            clearTimeout(this.timer);
            this.flush();
            return;
        }
        if (this.timer === 0) this.timer = setTimeout(this.flushCb, 250);
    }

    flush() {
        this.timer = 0;
        const cells = this.cells;
        if (cells === null) return;
        while (this.rows.length < cells.rows) {
            const d = document.createElement('div');
            this.rows.push(d);
            this.box.append(d);
        }
        while (this.rows.length > cells.rows) this.rows.pop().remove();
        const spoken = [];
        for (let y = 0; y < cells.rows; y++) {
            if (!this.stale[y]) continue;
            this.stale[y] = 0;
            const t = cells.rowText(y).replace(/ +$/, '');
            if (this.rows[y].textContent !== t) this.rows[y].textContent = t;
            if (this.said[y] && t !== '' && spoken.length < 8) spoken.push(t);
            this.said[y] = 0;
        }
        if (spoken.length > 0) this.live.textContent = spoken.join('\n');
    }

    dispose() {
        clearTimeout(this.timer);
        this.box.remove();
        this.live.remove();
    }
}

// hide keeps an element from sight and from the layout, not from a screen reader.
function hide(el) {
    const s = el.style;
    s.position = 'absolute';
    s.width = '1px';
    s.height = '1px';
    s.overflow = 'hidden';
    s.clipPath = 'inset(50%)';
    s.whiteSpace = 'pre';
    s.left = '0';
    s.top = '0';
}
