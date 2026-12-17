// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The screen as the drawing code reads it: the rows of a RowView (rows.js)
// turned into flat typed arrays, a few numbers a cell, with the theme's
// colours already applied. Rows are rebuilt only when a frame changes them,
// and a row a frame moved is copied, not rebuilt. Nothing here touches the
// page, so it runs under node's tests as it does in a browser.

import { Modes, RowFlags, Runs } from './rows.js';

// Per-cell flags.
export const F = Object.freeze({
    wide: 1, // the first column of a two-column character
    tail: 2, // the second column of one: drawn by the cell before it
    bold: 4,
    italic: 8,
    ulShift: 4, // three bits of underline: 1 single, 2 double, 3 curly, 4 dotted, 5 dashed
    ulMask: 7 << 4,
    strike: 128,
    over: 256,
    blink: 512,
    link: 1024,
    invisible: 2048,
    head: 4096, // the empty last column of a row whose wide character went on
    custom: 8192, // a character drawn from shapes, not from the font
});

const A_BOLD = 1, A_ITALIC = 2, A_FAINT = 4, A_BLINK = 8, A_INVERSE = 16, A_INVISIBLE = 32, A_STRIKE = 64, A_OVER = 128;
const CELL_EMPTY = 0, CELL_WIDE = 1, CELL_HEAD = 2, CELL_JOIN = 3;

// A glyph key above this is a cluster of several characters, by its number.
export const CLUSTER = 0x200000;
// The tables hold at least this many, and never fewer than a screen's cells: one screen,
// whatever it holds, fits in them, so a full table starts again once a screen at most.
const CLUSTERS_MIN = 8192, LINKS_MIN = 1024;

// xterm.js's default colours, so a switch between the two keeps the look.
export const DEFAULT_THEME = Object.freeze({
    foreground: '#ffffff',
    background: '#000000',
    cursor: '#ffffff',
    cursorAccent: '#000000',
    selection: '#ffffff',
    selectionAlpha: 0.3,
    link: null, // the text's own colour
    ansi: Object.freeze([
        '#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf',
        '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec',
    ]),
    boldBright: true,
});

// rgb reads #rgb or #rrggbb; anything else is null.
export function rgb(s) {
    if (typeof s !== 'string') return null;
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s.trim());
    if (!m) return null;
    let h = m[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    return parseInt(h, 16);
}

export const hex = (c) => `#${(c & 0xffffff).toString(16).padStart(6, '0')}`;

const mix = (a, b, t) => {
    const r = ((a >> 16) & 255) * (1 - t) + ((b >> 16) & 255) * t;
    const g = ((a >> 8) & 255) * (1 - t) + ((b >> 8) & 255) * t;
    const bl = (a & 255) * (1 - t) + (b & 255) * t;
    return (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(bl);
};

// resolveTheme is a theme with every colour a number and the 256 colours of
// the palette worked out; what it lacks comes from the default. colours are
// those a program set (a RowView's colours: OSC 4, 10, 11, 12), over it.
export function resolveTheme(t = {}, colours = null) {
    const d = DEFAULT_THEME;
    const pick = (k) => rgb(t[k]) ?? rgb(d[k]);
    const palette = new Uint32Array(256);
    for (let i = 0; i < 16; i++) palette[i] = rgb(t.ansi?.[i]) ?? rgb(d.ansi[i]);
    const level = [0, 95, 135, 175, 215, 255];
    for (let i = 0; i < 216; i++) {
        palette[16 + i] = (level[Math.floor(i / 36)] << 16) | (level[Math.floor(i / 6) % 6] << 8) | level[i % 6];
    }
    for (let i = 0; i < 24; i++) {
        const v = 8 + i * 10;
        palette[232 + i] = (v << 16) | (v << 8) | v;
    }
    const alpha = Number(t.selectionAlpha ?? d.selectionAlpha);
    const n = (c) => (c ? (c.r << 16) | (c.g << 8) | c.b : null);
    if (colours) for (const [i, c] of colours.palette) if (i >= 0 && i < 256) palette[i] = n(c);
    return {
        fg: n(colours?.fg) ?? pick('foreground'),
        bg: n(colours?.bg) ?? pick('background'),
        cursor: n(colours?.cursor) ?? pick('cursor'),
        cursorAccent: pick('cursorAccent'),
        selection: pick('selection'),
        selectionAlpha: Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : d.selectionAlpha,
        link: rgb(t.link),
        palette,
        boldBright: t.boldBright ?? d.boldBright,
    };
}

// custom says whether a character is drawn from shapes (draw-glyphs.js):
// box drawing, block elements, braille, powerline's shapes and sextants, so
// that they join their neighbours whatever the font, and show where the font
// has none (Menlo has no powerline).
export const custom = (c) => (c >= 0x2500 && c <= 0x259f) || (c >= 0x2800 && c <= 0x28ff) || (c >= 0xe0b0 && c <= 0xe0bf) ||
    c === 0xe0d2 || c === 0xe0d4 || (c >= 0x1fb00 && c <= 0x1fb3b);

// A Cells is the screen of one renderer, at the view's size.
export class Cells {
    constructor(theme) {
        this.theme = resolveTheme(theme);
        this.cols = 0;
        this.rows = 0;
        this.reverse = false;
        // Clusters and links by number, so a cell holds a number; bounded,
        // and started again (every row rebuilt) when full.
        this.clusters = [''];
        this.clusterIds = new Map();
        this.links = [''];
        this.linkIds = new Map();
        this.epoch = 0; // counts restarts of the two tables
        this.restarted = false; // the tables started again in this update: they do not again
        this.built = null; // the line each row was built from
        this.size(1, 1);
    }

    size(cols, rows) {
        this.cols = cols;
        this.rows = rows;
        const n = cols * rows;
        this.clusterMax = Math.max(CLUSTERS_MIN, n + 1);
        this.linkMax = Math.max(LINKS_MIN, n + 1);
        this.glyph = new Uint32Array(n);
        this.fg = new Uint32Array(n);
        this.bg = new Uint32Array(n);
        this.ul = new Uint32Array(n);
        this.flags = new Uint16Array(n);
        this.link = new Uint16Array(n);
        this.rowFlags = new Uint8Array(rows);
        // How a frame changed the rows: 0 not, 1 rebuilt, 2 moved from src.
        this.change = new Uint8Array(rows);
        this.src = new Int16Array(rows);
        this.scratch = { glyph: new Uint32Array(n), fg: new Uint32Array(n), bg: new Uint32Array(n), ul: new Uint32Array(n),
            flags: new Uint16Array(n), link: new Uint16Array(n), rowFlags: new Uint8Array(rows) };
        this.built = null;
    }

    setTheme(theme, colours = null) {
        this.theme = resolveTheme(theme, colours);
    }

    // update brings the cells to the view: rows whose line is the one they
    // were built from stay, rows whose line was built elsewhere are copied
    // from there (a frame's moves, however many frames since the last
    // update), and the rest are built. So it can run once a draw, whatever
    // number of frames came between. force builds every row. It fills
    // this.change (0 the same, 1 built, 2 copied from this.src) and says
    // whether every row was built.
    update(view, force = false) {
        this.restarted = false;
        return this.bring(view, force);
    }

    bring(view, force) {
        const lines = view.lines;
        const reverse = (view.modes & Modes.reverse) !== 0;
        const all = force || view.cols !== this.cols || view.rows !== this.rows || reverse !== this.reverse || this.built === null;
        if (view.cols !== this.cols || view.rows !== this.rows) this.size(view.cols, view.rows);
        this.reverse = reverse;
        const change = this.change, built = this.built, rows = this.rows;
        change.fill(0);
        if (all) {
            this.rebuildAll(lines);
            this.built = lines.slice();
            return true;
        }
        // A moved row is the line object it was built from: find where,
        // trying the last move's distance first, as a scroll moves every
        // row by one distance.
        let delta = 0, moved = 0, any = 0;
        for (let y = 0; y < rows; y++) {
            const line = lines[y];
            if (built[y] === line) continue;
            any++;
            let s = -1;
            const t = y + delta;
            if (t >= 0 && t < rows && built[t] === line) s = t;
            else {
                for (let i = 0; i < rows; i++) {
                    if (built[i] === line) {
                        s = i;
                        break;
                    }
                }
            }
            if (s >= 0) {
                change[y] = 2;
                this.src[y] = s;
                delta = s - y;
                moved++;
            } else {
                change[y] = 1;
            }
        }
        if (any === 0) return false;
        if (moved > 0) this.applyMoves();
        const epoch = this.epoch;
        for (let y = 0; y < rows; y++) {
            if (change[y] === 1) this.buildRow(y, lines[y]);
            built[y] = lines[y];
            // A table filled and started again: rows built before hold numbers of the old one.
            if (this.epoch !== epoch) return this.bring(view, true);
        }
        return false;
    }

    // applyMoves copies the moved rows from where they were, through the
    // scratch arrays, as every move reads the frame before.
    applyMoves() {
        const cols = this.cols, s = this.scratch;
        const G = this.glyph, FG = this.fg, BG = this.bg, UL = this.ul, FL = this.flags, LK = this.link;
        for (let y = 0; y < this.rows; y++) {
            if (this.change[y] !== 2) continue;
            const a = this.src[y] * cols, d = y * cols;
            for (let x = 0; x < cols; x++) {
                s.glyph[d + x] = G[a + x]; s.fg[d + x] = FG[a + x]; s.bg[d + x] = BG[a + x];
                s.ul[d + x] = UL[a + x]; s.flags[d + x] = FL[a + x]; s.link[d + x] = LK[a + x];
            }
            s.rowFlags[y] = this.rowFlags[this.src[y]];
        }
        for (let y = 0; y < this.rows; y++) {
            if (this.change[y] !== 2) continue;
            const d = y * cols;
            for (let x = d; x < d + cols; x++) {
                G[x] = s.glyph[x]; FG[x] = s.fg[x]; BG[x] = s.bg[x]; UL[x] = s.ul[x]; FL[x] = s.flags[x]; LK[x] = s.link[x];
            }
            this.rowFlags[y] = s.rowFlags[y];
        }
    }

    rebuildAll(lines) {
        const epoch = this.epoch;
        for (let y = 0; y < this.rows; y++) {
            this.buildRow(y, lines[y]);
            this.change[y] = 1;
            // A table filled and started again: rows built before hold numbers of the old one.
            if (this.epoch !== epoch) return this.rebuildAll(lines);
        }
    }

    // cluster and linkId are the number of a cluster or a link, the table started again when
    // full; -1 when it filled again in the same update, the screen built anew after the
    // restart: what does not fit is drawn without its marks or its link.
    cluster(s) {
        let id = this.clusterIds.get(s);
        if (id !== undefined) return id;
        if (this.clusters.length >= this.clusterMax) {
            if (this.restarted) return -1;
            this.restartTables();
        }
        id = this.clusters.length;
        this.clusters.push(s);
        this.clusterIds.set(s, id);
        return id;
    }

    linkId(s) {
        let id = this.linkIds.get(s);
        if (id !== undefined) return id;
        if (this.links.length >= this.linkMax) {
            if (this.restarted) return -1;
            this.restartTables();
        }
        id = this.links.length;
        this.links.push(s);
        this.linkIds.set(s, id);
        return id;
    }

    restartTables() {
        this.clusters = [''];
        this.clusterIds = new Map();
        this.links = [''];
        this.linkIds = new Map();
        this.epoch++;
        this.restarted = true;
    }

    // buildRow lays one line of the view into the arrays.
    buildRow(y, line) {
        const cols = this.cols, th = this.theme, pal = th.palette;
        const G = this.glyph, FG = this.fg, BG = this.bg, UL = this.ul, FL = this.flags, LK = this.link;
        const dfg = this.reverse ? th.bg : th.fg, dbg = this.reverse ? th.fg : th.bg;
        const base = y * cols;
        let x = 0;
        this.rowFlags[y] = line.flags & (RowFlags.wrapped | RowFlags.continuation);
        const b = line.bytes;
        for (const run = RUNS.of(line); run.next();) {
            const st = run.style;
            const a = st.attrs;
            let fg = dfg, bg = dbg;
            if (st.fg !== null) {
                let i = st.fg.r;
                if (st.fg.tag === 1) {
                    if (a & A_BOLD && th.boldBright && i < 8) i += 8;
                    fg = pal[i];
                } else fg = (st.fg.r << 16) | (st.fg.g << 8) | st.fg.b;
            }
            if (st.bg !== null) bg = st.bg.tag === 1 ? pal[st.bg.r] : (st.bg.r << 16) | (st.bg.g << 8) | st.bg.b;
            if ((a & A_INVERSE) !== 0) {
                const t = fg;
                fg = bg;
                bg = t;
            }
            if (a & A_FAINT) fg = mix(fg, bg, 0.5);
            let ul = fg;
            if (st.ul !== null) ul = st.ul.tag === 1 ? pal[st.ul.r] : (st.ul.r << 16) | (st.ul.g << 8) | st.ul.b;
            let fl = 0;
            if (a & A_BOLD) fl |= F.bold;
            if (a & A_ITALIC) fl |= F.italic;
            if (a & A_BLINK) fl |= F.blink;
            if (a & A_INVISIBLE) fl |= F.invisible;
            if (a & A_STRIKE) fl |= F.strike;
            if (a & A_OVER) fl |= F.over;
            fl |= ((a >> 8) & 7) << F.ulShift;
            let lk = 0;
            if (run.link !== '') {
                lk = this.linkId(run.link);
                if (lk < 0) lk = 0;
                else fl |= F.link;
            }
            const n = run.end;
            for (let i = run.start; i < n;) {
                const m = b[i];
                let c, size;
                if (m >= 0x20 && m < 0x80) {
                    c = m;
                    size = 1;
                } else if (m === CELL_EMPTY || m === CELL_HEAD) {
                    const o = base + x;
                    G[o] = 0; FG[o] = fg; BG[o] = bg; UL[o] = ul; FL[o] = fl | (m === CELL_HEAD ? F.head : 0); LK[o] = lk;
                    x++;
                    i++;
                    continue;
                } else if (m === CELL_JOIN) {
                    // More characters of the cell before: the cell becomes a cluster, numbered
                    // once whole, so its parts take no room in the table.
                    let p = base + x - 1;
                    if (FL[p] & F.tail) p--;
                    let s = G[p] >= CLUSTER ? this.clusters[G[p] - CLUSTER] : G[p] === 0 ? ' ' : String.fromCodePoint(G[p]);
                    while (i < n && b[i] === CELL_JOIN) {
                        s += String.fromCodePoint(decode(b, i + 1));
                        i += 1 + utf8Len(b[i + 1]);
                    }
                    const id = this.cluster(s);
                    if (id >= 0) {
                        G[p] = CLUSTER + id;
                        FL[p] &= ~F.custom;
                    }
                    continue;
                } else if (m === CELL_WIDE) {
                    c = decode(b, i + 1);
                    size = 1 + utf8Len(b[i + 1]);
                    const o = base + x;
                    G[o] = c; FG[o] = fg; BG[o] = bg; UL[o] = ul; FL[o] = fl | F.wide | (custom(c) ? F.custom : 0); LK[o] = lk;
                    if (x + 1 < cols) {
                        G[o + 1] = 0; FG[o + 1] = fg; BG[o + 1] = bg; UL[o + 1] = ul; FL[o + 1] = fl | F.tail; LK[o + 1] = lk;
                    }
                    x += 2;
                    i += size;
                    continue;
                } else {
                    c = decode(b, i);
                    size = utf8Len(m);
                }
                const o = base + x;
                G[o] = c === 0x20 ? 0 : c;
                FG[o] = fg; BG[o] = bg; UL[o] = ul; FL[o] = c >= 0x2500 && custom(c) ? fl | F.custom : fl; LK[o] = lk;
                x++;
                i += size;
            }
        }
        for (; x < cols; x++) {
            const o = base + x;
            G[o] = 0; FG[o] = dfg; BG[o] = dbg; UL[o] = dfg; FL[o] = 0; LK[o] = 0;
        }
    }

    // text is the characters of a cell: a space for an empty one, nothing
    // for the second column of a wide one.
    text(i) {
        const g = this.glyph[i];
        if (this.flags[i] & F.tail) return '';
        if (g === 0) return ' ';
        return g >= CLUSTER ? this.clusters[g - CLUSTER] : String.fromCodePoint(g);
    }

    // rowText is a row's characters from x0 to x1 (not included), and with
    // map an array that gets, for each column, its offset in the text.
    rowText(y, x0 = 0, x1 = this.cols, map = null) {
        let s = '';
        const base = y * this.cols;
        for (let x = x0; x < x1; x++) {
            if (map) map[x] = s.length;
            s += this.text(base + x);
        }
        return s;
    }
}

// One walker of runs for every row built: building a row makes nothing a run.
const RUNS = new Runs();

const utf8Len = (c) => (c < 0x80 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4);

// decode is the character at b[i]; the decoder has seen to it that it is
// well formed.
function decode(b, i) {
    const c0 = b[i];
    if (c0 < 0x80) return c0;
    if (c0 < 0xe0) return ((c0 & 0x1f) << 6) | (b[i + 1] & 0x3f);
    if (c0 < 0xf0) return ((c0 & 0x0f) << 12) | ((b[i + 1] & 0x3f) << 6) | (b[i + 2] & 0x3f);
    return ((c0 & 0x07) << 18) | ((b[i + 1] & 0x3f) << 12) | ((b[i + 2] & 0x3f) << 6) | (b[i + 3] & 0x3f);
}
