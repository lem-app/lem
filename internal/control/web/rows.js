// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The reader of the row stream, version 1: frames of a terminal's finished
// screen that the machine sends, ready to draw. The engine's
// internal/engine/resources/screen/rowwire.go writes them and has the form;
// protocol/vectors/rows-v1.json holds the cases both are held to.
//
// Nothing of a frame is trusted: every count and length is bounded before
// anything is made for it, every character is checked, and a frame refused
// leaves the view as it was.

export class RowsError extends Error {
    constructor(message) {
        super(message);
        this.name = 'RowsError';
    }
}

const VERSION = 1;
const FLAG_KEY = 1, FLAG_TITLE = 2, FLAG_STATUS = 4, FLAG_DIGEST = 8, FLAG_COLOURS = 16, FLAGS_KNOWN = 31;
const OP_MOVE = 1, OP_ROW = 2, OP_PATCH = 3;
const ROW_FLAGS_KNOWN = 3;
const CELL_EMPTY = 0, CELL_WIDE = 1, CELL_HEAD = 2, CELL_JOIN = 3;
const CURSOR_KNOWN = 15;
const MODES_KNOWN = 0xff;
const SIDE_MAX = 1000, TITLE_MAX = 4096, STATUS_MAX = 4096, LINK_MAX = 2048;
const JOIN_MAX = 31, SHAPE_MAX = 3;
const MOUSE_KNOWN = 0x3f, KITTY_KNOWN = 0x1f, ATTRS_KNOWN = 0x7ff;
const RUN_TEXT_MAX = 4 + (JOIN_MAX + 1) * 4;
const SEQ_MAX = 2 ** 35 - 1;

export const RowFlags = Object.freeze({ wrapped: 1, continuation: 2 });
export const CursorFlags = Object.freeze({ visible: 1, blinking: 2, inView: 4, wideTail: 8 });
export const Modes = Object.freeze({
    cursorKeys: 1, keypad: 2, bracketedPaste: 4, focusReports: 8,
    altScroll: 16, reverse: 32, altScreen: 64, held: 128,
});

const NO_STYLE = Object.freeze({ attrs: 0, fg: null, bg: null, ul: null });
const NO_COLOURS = Object.freeze({ fg: null, bg: null, cursor: null, palette: new Map() });
const encoder = new TextEncoder();

// digestOf is what rows hash to, as the engine's digestOf: FNV-1a of 32 bits over each row's
// flags, then each cell's characters, 0x1f, width, attributes (2 bytes, little-endian), three
// colours (a tag and three bytes each), link and 0x1e; 0x1d after each row. It reads the
// rows' bytes as they came, and makes nothing a cell or a run.
export function digestOf(lines, cols) {
    let h = 0x811c9dc5;
    const c = DIGEST_RUNS;
    for (const line of lines) {
        h = Math.imul(h ^ line.flags, FNV) >>> 0;
        const b = line.bytes;
        let x = 0;
        for (c.of(line); c.next();) {
            const end = c.end;
            for (let i = c.start; i < end;) {
                const m = b[i];
                let wide = 0, ts = i + 1, te = i + 1;
                if (m === CELL_HEAD) wide = 3;
                else if (m === CELL_WIDE) {
                    wide = 1;
                    te = ts + utf8Len(b[ts]);
                } else if (m !== CELL_EMPTY) {
                    ts = i;
                    te = i + utf8Len(m);
                }
                for (let k = ts; k < te; k++) h = Math.imul(h ^ b[k], FNV) >>> 0;
                i = te;
                // The characters joined to the cell follow it.
                while (i < end && b[i] === CELL_JOIN) {
                    const l = utf8Len(b[i + 1]);
                    for (let k = i + 1; k < i + 1 + l; k++) h = Math.imul(h ^ b[k], FNV) >>> 0;
                    i += 1 + l;
                }
                h = cellTail(h, wide, c.style, c.link);
                x++;
                if (wide === 1) {
                    h = cellTail(h, 2, c.style, c.link);
                    x++;
                }
            }
        }
        for (; x < cols; x++) h = cellTail(h, 0, NO_STYLE, '');
        h = Math.imul(h ^ 0x1d, FNV) >>> 0;
    }
    return h >>> 0;
}

const FNV = 16777619;

// cellTail hashes what follows a cell's characters: 0x1f, its width, its style, its link, 0x1e.
function cellTail(h, wide, st, link) {
    h = Math.imul(h ^ 0x1f, FNV) >>> 0;
    h = Math.imul(h ^ wide, FNV) >>> 0;
    h = Math.imul(h ^ (st.attrs & 0xff), FNV) >>> 0;
    h = Math.imul(h ^ (st.attrs >> 8), FNV) >>> 0;
    h = colourHash(h, st.fg);
    h = colourHash(h, st.bg);
    h = colourHash(h, st.ul);
    // The link's UTF-8, from its code points.
    for (let i = 0; i < link.length; i++) {
        const cp = link.codePointAt(i);
        if (cp > 0xffff) i++;
        if (cp < 0x80) h = Math.imul(h ^ cp, FNV) >>> 0;
        else if (cp < 0x800) {
            h = Math.imul(h ^ (0xc0 | (cp >> 6)), FNV) >>> 0;
            h = Math.imul(h ^ (0x80 | (cp & 0x3f)), FNV) >>> 0;
        } else if (cp < 0x10000) {
            h = Math.imul(h ^ (0xe0 | (cp >> 12)), FNV) >>> 0;
            h = Math.imul(h ^ (0x80 | ((cp >> 6) & 0x3f)), FNV) >>> 0;
            h = Math.imul(h ^ (0x80 | (cp & 0x3f)), FNV) >>> 0;
        } else {
            h = Math.imul(h ^ (0xf0 | (cp >> 18)), FNV) >>> 0;
            h = Math.imul(h ^ (0x80 | ((cp >> 12) & 0x3f)), FNV) >>> 0;
            h = Math.imul(h ^ (0x80 | ((cp >> 6) & 0x3f)), FNV) >>> 0;
            h = Math.imul(h ^ (0x80 | (cp & 0x3f)), FNV) >>> 0;
        }
    }
    return Math.imul(h ^ 0x1e, FNV) >>> 0;
}

function colourHash(h, c) {
    if (c === null) {
        for (let k = 0; k < 4; k++) h = Math.imul(h, FNV) >>> 0;
        return h;
    }
    h = Math.imul(h ^ c.tag, FNV) >>> 0;
    h = Math.imul(h ^ c.r, FNV) >>> 0;
    h = Math.imul(h ^ c.g, FNV) >>> 0;
    return Math.imul(h ^ c.b, FNV) >>> 0;
}

const utf8Len = (c) => (c < 0x80 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4);

// styleOf is the style of these attributes and colours (Reader.color's numbers). Frames name
// the same few styles over and over: the last one seen at each of a few thousand places is
// kept, so a frame of styles seen before makes none.
const STYLE_SLOTS = 4096;
const styleKeys = new Float64Array(STYLE_SLOTS * 2);
const styleSeen = new Array(STYLE_SLOTS).fill(null);
function styleOf(attrs, fg, bg, ul) {
    const k1 = attrs * 0x4000000 + fg, k2 = bg * 0x4000000 + ul;
    const h = Math.imul(attrs ^ Math.imul(fg, 0x9e3779b1) ^ Math.imul(bg, 0x85ebca6b) ^ Math.imul(ul, 0xc2b2ae35), 0x27d4eb2f) >>> 20;
    const o = styleSeen[h];
    if (o !== null && styleKeys[2 * h] === k1 && styleKeys[2 * h + 1] === k2) return o;
    const st = Object.freeze({ attrs, fg: colourOf(fg), bg: colourOf(bg), ul: colourOf(ul) });
    styleSeen[h] = st;
    styleKeys[2 * h] = k1;
    styleKeys[2 * h + 1] = k2;
    return st;
}

function colourOf(c) {
    if (c === 0) return null;
    const tag = c >>> 24;
    return tag === 1 ? Object.freeze({ tag, r: c & 0xff, g: 0, b: 0 }) : Object.freeze({ tag, r: (c >> 16) & 0xff, g: (c >> 8) & 0xff, b: c & 0xff });
}
const utf8 = new TextDecoder();

// rune is the character at b[i], read no further than end, or -1 where the bytes are not
// UTF-8, as Go's utf8.DecodeRune reads them; runeLen is then its length in bytes (1 for -1).
// Returned apart, so that reading text makes nothing a character.
let runeLen = 1;
function rune(b, i, end = b.length) {
    const c0 = b[i];
    runeLen = 1;
    if (c0 < 0x80) return c0;
    const n = end - i;
    if (c0 >= 0xc2 && c0 <= 0xdf) {
        if (n < 2 || (b[i + 1] & 0xc0) !== 0x80) return -1;
        runeLen = 2;
        return ((c0 & 0x1f) << 6) | (b[i + 1] & 0x3f);
    }
    if (c0 >= 0xe0 && c0 <= 0xef) {
        if (n < 3) return -1;
        const c1 = b[i + 1], c2 = b[i + 2];
        const lo = c0 === 0xe0 ? 0xa0 : 0x80, hi = c0 === 0xed ? 0x9f : 0xbf;
        if (c1 < lo || c1 > hi || (c2 & 0xc0) !== 0x80) return -1;
        runeLen = 3;
        return ((c0 & 0x0f) << 12) | ((c1 & 0x3f) << 6) | (c2 & 0x3f);
    }
    if (c0 >= 0xf0 && c0 <= 0xf4) {
        if (n < 4) return -1;
        const c1 = b[i + 1], c2 = b[i + 2], c3 = b[i + 3];
        const lo = c0 === 0xf0 ? 0x90 : 0x80, hi = c0 === 0xf4 ? 0x8f : 0xbf;
        if (c1 < lo || c1 > hi || (c2 & 0xc0) !== 0x80 || (c3 & 0xc0) !== 0x80) return -1;
        runeLen = 4;
        return ((c0 & 0x07) << 18) | ((c1 & 0x3f) << 12) | ((c2 & 0x3f) << 6) | (c3 & 0x3f);
    }
    return -1;
}

// varintMost is the most bytes a minimal varint of a number no greater than most takes.
const varintMost = (most) => (most < 0x80 ? 1 : most < 0x4000 ? 2 : most < 0x200000 ? 3 : most < 0x10000000 ? 4 : most < 2 ** 35 ? 5
    : Math.ceil(Math.log2(most + 1) / 7));

const control = (c) => c < 0x20 || (c >= 0x7f && c <= 0x9f);

class Reader {
    constructor(b) {
        this.b = b;
        this.at = 0;
    }

    fail(what) {
        throw new RowsError(`rows: frame refused: at byte ${this.at}: ${what}`);
    }

    u8() {
        if (this.at >= this.b.length) this.fail('ends early');
        return this.b[this.at++];
    }

    // A varint no greater than most, of no more bytes than most needs: at most 5 for a
    // frame's numbers, 8 for an address.
    uv(most, what) {
        let x = 0;
        const n = varintMost(most);
        for (let i = 0; i < n; i++) {
            const c = this.u8();
            x += (c & 0x7f) * 2 ** (7 * i);
            if (c < 0x80) {
                if (i > 0 && c === 0) this.fail(`${what}: a varint longer than it needs to be`);
                if (x > most) this.fail(`${what} ${x} is over ${most}`);
                return x;
            }
        }
        this.fail(`${what}: a varint of more than ${n} bytes`);
    }

    u32() {
        const b = this.bytes(4);
        return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
    }

    // A u64 as 16 hexadecimal digits: an epoch is compared, never added.
    u64hex() {
        const lo = this.u32(), hi = this.u32();
        return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
    }

    rgb() {
        const b = this.bytes(3);
        return { r: b[0], g: b[1], b: b[2] };
    }

    colours() {
        const set = this.u8();
        if (set & ~7) this.fail(`colours ${set}`);
        const c = { fg: null, bg: null, cursor: null, palette: new Map() };
        if (set & 1) c.fg = this.rgb();
        if (set & 2) c.bg = this.rgb();
        if (set & 4) c.cursor = this.rgb();
        const n = this.uv(256, 'palette entries');
        let last = -1;
        for (let i = 0; i < n; i++) {
            const idx = this.u8();
            const x = this.rgb();
            if (idx <= last) this.fail('palette entries out of order');
            last = idx;
            c.palette.set(idx, x);
        }
        return c;
    }

    bytes(n) {
        const at = this.skip(n);
        return this.b.subarray(at, this.at);
    }

    // skip passes n bytes and says where they began.
    skip(n) {
        if (this.b.length - this.at < n) this.fail('ends early');
        const at = this.at;
        this.at += n;
        return at;
    }

    text(most, what) {
        const b = this.bytes(this.uv(most, `${what} length`));
        for (let i = 0; i < b.length;) {
            const c = rune(b, i);
            if (c < 0) this.fail(`${what} is not UTF-8`);
            if (control(c)) this.fail(`${what} holds a control character`);
            i += runeLen;
        }
        return utf8.decode(b);
    }

    // color reads a colour as a number: 0 none, 1 << 24 and a palette index, 2 << 24 and RGB.
    color(what) {
        const tag = this.u8();
        if (tag === 0) return 0;
        if (tag === 1) return 0x1000000 | this.u8();
        if (tag === 2) {
            const at = this.skip(3), b = this.b;
            return 0x2000000 | (b[at] << 16) | (b[at + 1] << 8) | b[at + 2];
        }
        this.fail(`${what} colour of kind ${tag}`);
    }

    // tables reads the styles and links, no more of either than there are cells: each is used by
    // a cell at least. What is kept of them is no more than the frame's bytes.
    tables(cells) {
        const nstyles = this.uv(cells, 'styles');
        const styles = [];
        for (let i = 0; i < nstyles; i++) {
            const attrs = this.uv(ATTRS_KNOWN, 'attributes');
            const fg = this.color('fg'), bg = this.color('bg'), ul = this.color('underline');
            styles.push(styleOf(attrs, fg, bg, ul));
        }
        const nlinks = this.uv(cells, 'links');
        const links = [];
        for (let i = 0; i < nlinks; i++) {
            const l = this.text(LINK_MAX, 'link');
            if (l === '') this.fail('an empty link');
            links.push(l);
        }
        return [styles, links];
    }

    // line reads a row's flags and runs, which must fit the row from column col. The row keeps
    // its runs as the frame's own bytes: nothing is made for a run or a character.
    line(col, cols, styles, links) {
        const flags = this.u8();
        if (flags & ~ROW_FLAGS_KNOWN) this.fail(`unknown row flags ${flags}`);
        const nruns = this.uv(cols, 'runs');
        const begin = this.at;
        for (let i = 0; i < nruns; i++) {
            this.uv(styles.length, 'style');
            this.uv(links.length, 'link');
            const n = this.uv((cols - col) * RUN_TEXT_MAX, 'run length');
            const at = this.skip(n);
            if (n === 0) this.fail('an empty run');
            const w = runWidth(this.b, at, this.at);
            if (w < 0) this.fail("a run's cells are not well formed");
            if (col + w > cols) this.fail(`a row of more than ${cols} columns`);
            col += w;
        }
        return new Line(flags, nruns, this.b.subarray(begin, this.at), styles, links);
    }
}

// runWidth is the columns of the cells in b from start to end, or -1 when they are not well
// formed.
function runWidth(b, start, end) {
    let w = 0, joinable = false, joined = 0;
    for (let i = start; i < end;) {
        const m = b[i];
        if (m === CELL_EMPTY || m === CELL_HEAD) {
            i++; w++; joinable = false;
            continue;
        }
        if (m === CELL_WIDE || m === CELL_JOIN) {
            if (i + 1 >= end) return -1;
            const c = rune(b, i + 1, end);
            if (c < 0 || control(c)) return -1;
            i += 1 + runeLen;
            if (m === CELL_WIDE) {
                w += 2; joinable = true; joined = 0;
                continue;
            }
            if (!joinable || joined === JOIN_MAX) return -1;
            joined++;
            continue;
        }
        if (m < 0x20) return -1;
        const c = rune(b, i, end);
        if (c < 0 || control(c)) return -1;
        i += runeLen; w++; joinable = true; joined = 0;
    }
    return w;
}

// A Line is a row: its flags, and its runs as the frame sent them, n of them in bytes: for
// each, the style's and the link's number in the frame's tables (0 none), the length of its
// cells' bytes, and those. Runs reads them in turn.
export class Line {
    constructor(flags, n, bytes, styles, links) {
        this.flags = flags;
        this.n = n;
        this.bytes = bytes;
        this.styles = styles;
        this.links = links;
    }

    // runs is the runs as {style, link, text}, made when asked: for readers that are not hot.
    get runs() {
        const out = [];
        for (const c = new Runs().of(this); c.next();) out.push({ style: c.style, link: c.link, text: this.bytes.subarray(c.start, c.end) });
        return out;
    }
}

// Runs walks a line's runs, one object for any number of lines: of(line), then while next(),
// style, link and the run's cells in line.bytes from start to end.
export class Runs {
    constructor() {
        this.line = null;
        this.b = null;
        this.at = 0;
        this.left = 0;
        this.style = NO_STYLE;
        this.link = '';
        this.start = 0;
        this.end = 0;
    }

    of(line) {
        this.line = line;
        this.b = line.bytes;
        this.at = 0;
        this.left = line.n;
        return this;
    }

    next() {
        if (this.left === 0) return false;
        this.left--;
        const si = this.uv(), li = this.uv(), n = this.uv();
        this.style = si ? this.line.styles[si - 1] : NO_STYLE;
        this.link = li ? this.line.links[li - 1] : '';
        this.start = this.at;
        this.at += n;
        this.end = this.at;
        return true;
    }

    // A varint the reader has already held to its bounds.
    uv() {
        let x = 0, s = 1, c;
        do {
            c = this.b[this.at++];
            x += (c & 0x7f) * s;
            s *= 128;
        } while (c >= 0x80);
        return x;
    }
}

const DIGEST_RUNS = new Runs();
const EMPTY_LINE = Object.freeze(new Line(0, 0, new Uint8Array(0), [], []));

// A RowView is a reader's screen: what the frames read so far make of it.
export class RowView {
    constructor() {
        // The screen's epoch, as 16 hexadecimal digits.
        this.epoch = '';
        this.seq = 0;
        this.colours = NO_COLOURS;
        // The last frame's digest is not what these rows hash to: ask for a whole frame.
        this.wrong = false;
        this.cols = 0;
        this.rows = 0;
        this.cursor = { x: 0, y: 0, flags: 0, shape: 0 };
        this.modes = 0;
        this.mouse = 0;
        this.kitty = 0;
        this.title = '';
        this.status = '';
        this.lines = [];
    }

    // apply reads one frame onto the view and returns the rows that changed;
    // a frame refused throws RowsError and changes nothing.
    apply(frame) {
        const r = new Reader(frame);
        const ver = r.u8();
        if (ver !== VERSION) r.fail(`version ${ver}, not ${VERSION}`);
        const flags = r.u8();
        if (flags & ~FLAGS_KNOWN) r.fail(`unknown flags ${flags}`);
        const key = (flags & FLAG_KEY) !== 0;
        const epoch = r.u64hex();
        const seq = r.uv(SEQ_MAX, 'seq');
        const base = r.uv(SEQ_MAX, 'base');
        const cols = r.uv(SIDE_MAX, 'cols');
        const rows = r.uv(SIDE_MAX, 'rows');
        if (cols === 0 || rows === 0) r.fail(`a screen of ${cols}x${rows}`);
        if (seq === 0) r.fail('frame 0');
        if (key && base !== 0) r.fail('a key frame with a base');
        if (!key) {
            if (this.seq === 0 || base !== this.seq || epoch !== this.epoch) r.fail(`a change to frame ${base}, and the view is at ${this.seq}`);
            if (cols !== this.cols || rows !== this.rows) r.fail(`a change at ${cols}x${rows} to a view of ${this.cols}x${this.rows}`);
        }
        if (seq <= base) r.fail(`frame ${seq} after ${base}`);
        const cursor = { x: r.uv(cols - 1, 'cursor column'), y: r.uv(rows - 1, 'cursor row'), flags: r.u8(), shape: r.u8() };
        if (cursor.flags & ~CURSOR_KNOWN) r.fail(`unknown cursor flags ${cursor.flags}`);
        if (cursor.shape > SHAPE_MAX) r.fail(`cursor shape ${cursor.shape}`);
        const modes = r.uv(MODES_KNOWN, 'modes');
        const mouse = r.u8();
        const kitty = r.u8();
        if (mouse & ~MOUSE_KNOWN || (mouse & 7) > 4 || mouse >> 3 > 4) r.fail(`mouse ${mouse}`);
        if (kitty & ~KITTY_KNOWN) r.fail(`keyboard flags ${kitty}`);
        const digest = flags & FLAG_DIGEST ? r.u32() : null;
        let colours = key ? NO_COLOURS : this.colours;
        if (flags & FLAG_COLOURS) colours = r.colours();
        let title = key ? '' : this.title, status = key ? '' : this.status;
        if (flags & FLAG_TITLE) title = r.text(TITLE_MAX, 'title');
        if (flags & FLAG_STATUS) status = r.text(STATUS_MAX, 'status');
        const [styles, links] = r.tables(cols * rows);
        const nops = r.uv(2 * rows, 'ops');
        const lines = key ? new Array(rows).fill(EMPTY_LINE) : this.lines.slice();
        const taken = new Uint8Array(rows);
        const changed = [];
        let last = -1;
        for (let i = 0; i < nops; i++) {
            const op = r.u8();
            if (op === OP_MOVE) {
                const src = r.uv(rows - 1, 'move from');
                const dst = r.uv(rows - 1, 'move to');
                const n = r.uv(rows, 'rows moved');
                if (key) r.fail('a move in a key frame');
                if (last >= 0) r.fail('a move after a row');
                if (n === 0 || src + n > rows || dst + n > rows) r.fail(`a move of ${n} rows from ${src} to ${dst}`);
                for (let k = 0; k < n; k++) {
                    if (taken[dst + k]) r.fail(`row ${dst + k} moved to twice`);
                    taken[dst + k] = 1;
                    lines[dst + k] = this.lines[src + k];
                    changed.push(dst + k);
                }
            } else if (op === OP_ROW) {
                const y = r.uv(rows - 1, 'row');
                if (y <= last || taken[y]) r.fail(`row ${y} out of order or twice`);
                last = y;
                taken[y] = 1;
                lines[y] = r.line(0, cols, styles, links);
                changed.push(y);
            } else if (op === OP_PATCH) {
                const y = r.uv(rows - 1, 'row');
                const x = r.uv(cols - 1, 'patch column');
                if (key) r.fail('a patch in a key frame');
                if (y <= last) r.fail(`row ${y} out of order or twice`);
                last = y;
                const p = r.line(x, cols, styles, links);
                if (p.n === 0) r.fail('an empty patch');
                const l = splice(lines[y], x, p);
                if (!l) r.fail(`a patch of row ${y} at column ${x} inside a wide character`);
                lines[y] = l;
                if (!taken[y]) changed.push(y);
                taken[y] = 1;
            } else {
                r.fail(`op ${op}`);
            }
        }
        if (r.at !== frame.length) r.fail(`${frame.length - r.at} bytes after the frame`);
        // Wrong until a whole frame comes: a frame without a digest says nothing either way.
        const wrong = (this.wrong && !key) || (digest !== null && digestOf(lines, cols) !== digest);
        Object.assign(this, { epoch, seq, cols, rows, cursor, modes, mouse, kitty, title, status, colours, lines, wrong });
        return key ? null : changed;
    }
}

// frameHead is a frame's epoch and number, as the engine's FrameHead reads them, or null where
// the head is not well formed (apply then says why).
export function frameHead(frame) {
    try {
        const r = new Reader(frame);
        if (r.u8() !== VERSION) return null;
        r.u8();
        const epoch = r.u64hex();
        return { epoch, seq: r.uv(SEQ_MAX, 'seq') };
    } catch (e) {
        if (e instanceof RowsError) return null;
        throw e;
    }
}

// Tokens is a line's cells in reused arrays: for each, where its bytes start and end (the
// characters joined to it among them), its column, its width and its run; and each run's style
// and link. Patches read lines into two of them, so that a patch makes nothing a cell.
class Tokens {
    constructor() {
        this.n = 0;
        this.start = new Int32Array(64);
        this.end = new Int32Array(64);
        this.col = new Int32Array(64);
        this.w = new Uint8Array(64);
        this.run = new Int32Array(64);
        this.style = [];
        this.link = [];
        this.cursor = new Runs();
    }

    read(line) {
        this.n = 0;
        let x = 0, r = 0;
        const b = line.bytes;
        for (const c = this.cursor.of(line); c.next(); r++) {
            this.style[r] = c.style;
            this.link[r] = c.link;
            for (let i = c.start; i < c.end;) {
                const m = b[i];
                let w = 1, size = 1;
                if (m === CELL_WIDE) {
                    w = 2;
                    size = 1 + utf8Len(b[i + 1]);
                } else if (m !== CELL_EMPTY && m !== CELL_HEAD) {
                    size = utf8Len(m);
                }
                let e = i + size;
                while (e < c.end && b[e] === CELL_JOIN) e += 1 + utf8Len(b[e + 1]);
                this.push(i, e, x, w, r);
                x += w;
                i = e;
            }
        }
        return this;
    }

    push(start, end, col, w, run) {
        const k = this.n++;
        if (k === this.start.length) {
            const grow = (a) => {
                const b = new a.constructor(a.length * 2);
                b.set(a);
                return b;
            };
            this.start = grow(this.start); this.end = grow(this.end); this.col = grow(this.col); this.w = grow(this.w); this.run = grow(this.run);
        }
        this.start[k] = start; this.end[k] = end; this.col[k] = col; this.w[k] = w; this.run[k] = run;
    }

    // boundary says whether no cell lies across column x.
    boundary(x) {
        for (let k = 0; k < this.n; k++) if (this.col[k] < x && x < this.col[k] + this.w[k]) return false;
        return true;
    }
}

const OLD = new Tokens(), PATCH = new Tokens();

// LineWriter writes the runs of a new line into one growing buffer, and the styles and links
// they use into the line's own tables.
class LineWriter {
    constructor() {
        this.b = new Uint8Array(1024);
        this.len = 0;
        this.n = 0;
        this.styles = null;
        this.links = null;
    }

    begin() {
        this.len = 0;
        this.n = 0;
        this.styles = [];
        this.links = [];
    }

    room(k) {
        if (this.len + k <= this.b.length) return;
        const b = new Uint8Array(Math.max(this.b.length * 2, this.len + k));
        b.set(this.b.subarray(0, this.len));
        this.b = b;
    }

    uv(x) {
        this.room(8);
        while (x >= 0x80) {
            this.b[this.len++] = (x % 0x80) | 0x80;
            x = Math.floor(x / 0x80);
        }
        this.b[this.len++] = x;
    }

    // run writes a run of style st and link lk whose cells are src from start to end.
    run(st, lk, src, start, end) {
        if (end <= start) return;
        let si = 0, li = 0;
        if (st !== NO_STYLE) {
            si = this.styles.indexOf(st) + 1;
            if (si === 0) si = this.styles.push(st);
        }
        if (lk !== '') {
            li = this.links.indexOf(lk) + 1;
            if (li === 0) li = this.links.push(lk);
        }
        this.uv(si);
        this.uv(li);
        this.uv(end - start);
        this.room(end - start);
        this.b.set(src.subarray(start, end), this.len);
        this.len += end - start;
        this.n++;
    }

    // blanks writes a run of n empty cells of no style.
    blanks(n) {
        if (n <= 0) return;
        this.uv(0);
        this.uv(0);
        this.uv(n);
        this.room(n);
        this.b.fill(CELL_EMPTY, this.len, this.len + n);
        this.len += n;
        this.n++;
    }

    end(flags) {
        return new Line(flags, this.n, this.b.slice(0, this.len), this.styles, this.links);
    }
}

const WRITER = new LineWriter();

// runsOf writes the cells of t from k to j (not included), a run at a time.
function runsOf(w, t, src, k, j) {
    while (k < j) {
        const r = t.run[k];
        let e = k;
        while (e < j && t.run[e] === r) e++;
        w.run(t.style[r], t.link[r], src, t.start[k], t.end[e - 1]);
        k = e;
    }
}

// splice is old with p's cells from column x, and p's flags; null when an end
// of p falls inside a wide character of old.
function splice(old, x, p) {
    const ot = OLD.read(old), pt = PATCH.read(p);
    const end = x + pt.col[pt.n - 1] + pt.w[pt.n - 1];
    if (!ot.boundary(x) || !ot.boundary(end)) return null;
    const w = WRITER;
    w.begin();
    let k = 0, at = 0;
    while (k < ot.n && ot.col[k] < x) k++;
    runsOf(w, ot, old.bytes, 0, k);
    if (k > 0) at = ot.col[k - 1] + ot.w[k - 1];
    w.blanks(x - at);
    runsOf(w, pt, p.bytes, 0, pt.n);
    while (k < ot.n && ot.col[k] < end) k++;
    runsOf(w, ot, old.bytes, k, ot.n);
    return w.end(p.flags);
}

// writeText is line with text (printable ASCII, a cell a character, of no style) written over
// its cells from column x, with flags; null where an end falls inside a wide character. The
// page's own words over the rows, as a terminal writes them over a row.
export function writeText(line, x, text, flags = line.flags) {
    if (text === '') return line;
    const b = [0, 0];
    let n = text.length;
    for (; n >= 0x80; n = Math.floor(n / 0x80)) b.push((n % 0x80) | 0x80);
    b.push(n);
    for (let i = 0; i < text.length; i++) b.push(text.charCodeAt(i));
    return splice(line, x, new Line(flags, 1, Uint8Array.from(b), [], []));
}

// cells is a line as cols cells: {text, wide, style, link}, wide being 0 a
// narrow cell, 1 the first column of a wide one, 2 its second, 3 the empty
// end of a row whose wide character went on to the next.
export function cells(line, cols) {
    const out = [];
    for (let x = 0; x < cols; x++) out.push({ text: '', wide: 0, style: NO_STYLE, link: '' });
    let x = 0;
    const b = line.bytes;
    for (const run = new Runs().of(line); run.next();) {
        // A run fits its row (apply saw to it), and a character joined to the
        // row's last cell comes after the column past it.
        for (let i = run.start; i < run.end;) {
            if (b[i] === CELL_JOIN) {
                const size = utf8Len(b[i + 1]);
                let p = out[x - 1];
                if (p.wide === 2) p = out[x - 2];
                p.text += utf8.decode(b.subarray(i + 1, i + 1 + size));
                i += 1 + size;
                continue;
            }
            const c = out[x];
            c.style = run.style;
            c.link = run.link;
            const m = b[i];
            if (m === CELL_EMPTY) {
                i++; x++;
            } else if (m === CELL_HEAD) {
                c.wide = 3; i++; x++;
            } else if (m === CELL_WIDE) {
                const size = utf8Len(b[i + 1]);
                c.text = utf8.decode(b.subarray(i + 1, i + 1 + size));
                i += 1 + size;
                c.wide = 1;
                if (x + 1 < cols) Object.assign(out[x + 1], { wide: 2, style: run.style, link: run.link });
                x += 2;
            } else {
                const size = utf8Len(m);
                c.text = utf8.decode(b.subarray(i, i + size));
                i += size; x++;
            }
        }
    }
    return out;
}

const color = (c) => (c ? `${c.tag},${c.r},${c.g},${c.b}` : '0');
const rgbCanon = (c) => (c ? `${c.r},${c.g},${c.b}` : '-');

function colourCanon(c) {
    const idx = [...c.palette.keys()].sort((a, b) => a - b).map((i) => `${i}:${rgbCanon(c.palette.get(i))}`);
    return `${rgbCanon(c.fg)} ${rgbCanon(c.bg)} ${rgbCanon(c.cursor)} ${idx.join(' ')}`;
}

// canon is the view as one string, the same as the Go tests' canon: what
// the two readers are compared by.
export function canon(v) {
    const parts = [
        `${v.epoch} ${v.seq} ${v.cols} ${v.rows} ${v.wrong ? 1 : 0}`,
        `${v.cursor.x} ${v.cursor.y} ${v.cursor.flags} ${v.cursor.shape}`,
        `${v.modes} ${v.mouse} ${v.kitty}`,
        `${v.title}\x1f${v.status}`,
        colourCanon(v.colours),
    ];
    for (const line of v.lines) {
        const cs = cells(line, v.cols).map((c) => [c.text, c.wide, c.style.attrs, color(c.style.fg), color(c.style.bg), color(c.style.ul), c.link].join('\x1f'));
        parts.push(`${line.flags}:${cs.join('\x1e')}`);
    }
    return parts.join('\n');
}

// The DATs that carry frames on a terminal stream whose SYN asked "frames":{"v":[1]} and whose
// reply said "frames":{"v":1}: tag 10, a flag (1 on a frame's last piece), a piece; and the
// ack a frame sends for each frame drawn. Other DATs of the stream may come between the pieces
// of a frame: only tag 10 goes to the assembler.
export const TAG_FRAMES = 10, TAG_FRAMES_ACK = 11;
// A program's copy, in pieces (CopyAssembler): its text, to the owner's tab that typed, which
// asks before putting it on the clipboard, or word that it was too long and nothing was copied;
// and the bell, no payload.
export const TAG_FRAMES_COPY = 12, TAG_FRAMES_BELL = 13;
// On a stream of frames, history and find go on tag 6: an ask whole in one DAT, tag first; an
// answer in pieces as a frame's are (FrameAssembler with TAG_HISTORY).
export const TAG_HISTORY = 6;
// No frame of a screen of 1000x1000 cells comes near this.
const FRAME_MAX = 192 << 20;

// FrameAssembler puts a frame together from its pieces: push each DAT's payload, tag first;
// it returns the frame once its last piece is in, else null. Throws RowsError on a DAT that is
// not a piece, or a frame past the bound.
export class FrameAssembler {
    // tag is TAG_FRAMES for frames, TAG_HISTORY for answers of history and find.
    constructor(tag = TAG_FRAMES) {
        this.tag = tag;
        this.parts = [];
        this.size = 0;
    }

    push(dat) {
        if (dat.length < 2 || dat[0] !== this.tag || dat[1] > 1) throw new RowsError('rows: not a piece of a frame');
        const piece = dat.subarray(2);
        this.size += piece.length;
        if (this.size > FRAME_MAX) throw new RowsError('rows: a frame past the bound');
        this.parts.push(piece);
        if (dat[1] !== 1) return null;
        const out = new Uint8Array(this.size);
        let o = 0;
        for (const p of this.parts) { out.set(p, o); o += p.length; }
        this.parts = [];
        this.size = 0;
        return out;
    }
}

// The flag of a copy's only piece when the copy was too long to take.
const COPY_TOO_LONG = 2;
// A copy is at most 100 KB of text (osc52.MaxText), less than a piece's head per piece.
const COPY_MAX = 100 * 1024;
const PIECE_MAX = 32768;

// CopyAssembler puts a program's copy together from its pieces (tag 12): push each DAT's
// payload, tag first; it returns null until the last piece, then { text } (a string) or
// { tooLong: true }. Throws RowsError on a DAT that is not a piece of a copy.
export class CopyAssembler {
    constructor() {
        this.parts = [];
        this.size = 0;
    }

    push(dat) {
        const flags = dat.length >= 2 ? dat[1] : -1;
        const tooLong = (flags & COPY_TOO_LONG) !== 0, last = (flags & 1) !== 0;
        const piece = dat.subarray(2);
        if (flags < 0 || dat.length > PIECE_MAX || dat[0] !== TAG_FRAMES_COPY || (flags & ~(1 | COPY_TOO_LONG)) !== 0 ||
            (tooLong ? !last || piece.length > 0 || this.parts.length > 0 : piece.length === 0)) {
            this.parts = [];
            this.size = 0;
            throw new RowsError('rows: not a piece of a copy');
        }
        if (tooLong) return { tooLong: true };
        this.size += piece.length;
        if (this.size > COPY_MAX) {
            this.parts = [];
            this.size = 0;
            throw new RowsError('rows: a copy past the bound');
        }
        this.parts.push(piece);
        if (!last) return null;
        const out = new Uint8Array(this.size);
        let o = 0;
        for (const p of this.parts) { out.set(p, o); o += p.length; }
        this.parts = [];
        this.size = 0;
        try {
            return { text: new TextDecoder('utf-8', { fatal: true }).decode(out) };
        } catch (e) {
            throw new RowsError('rows: a copy that is not UTF-8');
        }
    }
}

// encodeAck is the DAT that says frame seq was drawn, and how often the frame draws; whole
// asks for a whole frame, when the view is wrong (RowView.wrong).
export function encodeAck(seq, drawMs, whole = false) {
    const b = new Uint8Array(12);
    const dv = new DataView(b.buffer);
    b[0] = TAG_FRAMES_ACK;
    dv.setBigUint64(1, BigInt(seq), true);
    dv.setUint16(9, Math.min(Math.max(Math.round(drawMs), 0), 65535), true);
    b[11] = whole ? 1 : 0;
    return b;
}

// History and find on a stream of frames, version 1 (rowwire.go's sibling historywire.go has
// the form): asks the frame sends, answers it is sent. An address is a row of the primary
// screen and its scrollback counted from the first row the terminal had; it stays the row's
// while output comes. layout counts the times rows were laid out again at another width:
// after one, a row keeps its distance from the screen's bottom row, and the bottom row its
// address.
const HISTORY_VERSION = 1;
export const Ask = Object.freeze({ page: 1, find: 2, stop: 3 });
export const HistoryStatus = Object.freeze({ ok: 0, reflowed: 1, unavailable: 2, busy: 3, cut: 4 });
const PAGE_MAX = 256, NEEDLE_MAX = 256, HITS_MAX = 512, HIT_ROWS = NEEDLE_MAX, ADDR_MAX = 2 ** 53 - 1;
const U32_MAX = 2 ** 32 - 1;

class Writer {
    constructor() { this.b = []; }
    u8(c) { this.b.push(c); }
    uv(x) {
        if (!Number.isInteger(x) || x < 0 || x > ADDR_MAX) throw new RowsError(`rows: ${x} is not a number to send`);
        while (x >= 0x80) { this.b.push((x % 0x80) | 0x80); x = Math.floor(x / 0x80); }
        this.b.push(x);
    }
    bytes() { return Uint8Array.from(this.b); }
}

// encodeAsk writes an ask, as the DAT that carries it with dat: {kind, id, layout, from, count} for a page (count 1..256), {kind,
// id, layout, needle} for a find (1..256 bytes of UTF-8, no control), {kind, id, layout} to stop
// the find id.
export function encodeAsk(a, dat = false) {
    const w = new Writer();
    if (dat) w.u8(TAG_HISTORY);
    w.u8(HISTORY_VERSION);
    w.u8(a.kind);
    if (a.id > U32_MAX || a.layout > U32_MAX) throw new RowsError('rows: an id or layout past 32 bits');
    w.uv(a.id);
    w.uv(a.layout);
    if (a.kind === Ask.page) {
        if (a.count < 1 || a.count > PAGE_MAX) throw new RowsError(`rows: a page of ${a.count} rows`);
        w.uv(a.from);
        w.uv(a.count);
    } else if (a.kind === Ask.find) {
        const n = encoder.encode(a.needle);
        if (n.length < 1 || n.length > NEEDLE_MAX || [...a.needle].some((c) => control(c.codePointAt(0)))) throw new RowsError('rows: a needle that cannot be sent');
        w.uv(n.length);
        for (const c of n) w.u8(c);
    } else if (a.kind !== Ask.stop) {
        throw new RowsError(`rows: ask kind ${a.kind}`);
    }
    return w.bytes();
}

// decodeAnswer reads an answer, trusting nothing of it: {kind, id, screen (16 hexadecimal
// digits), layout, status, oldest, newest}, and for a page {cols, first, gone, lines} whose
// lines are as a RowView's, the first at address first; for a find {more, hits}, each
// {addr, x, endAddr, endX}, newest first.
export function decodeAnswer(b) {
    const r = new Reader(b);
    const ver = r.u8();
    if (ver !== HISTORY_VERSION) r.fail(`answer version ${ver}`);
    const a = { kind: r.u8() };
    a.id = r.uv(U32_MAX, 'id');
    a.screen = r.u64hex();
    a.layout = r.uv(U32_MAX, 'layout');
    a.status = r.u8();
    if (a.status > HistoryStatus.cut) r.fail(`status ${a.status}`);
    a.oldest = r.uv(ADDR_MAX, 'oldest');
    a.newest = r.uv(ADDR_MAX, 'newest');
    if (a.oldest > a.newest + 1) r.fail(`oldest ${a.oldest} after newest ${a.newest}`);
    if (a.kind === Ask.page) {
        a.cols = r.uv(SIDE_MAX, 'cols');
        a.first = r.uv(ADDR_MAX, 'first');
        a.gone = r.uv(PAGE_MAX, 'gone');
        if (a.cols === 0) r.fail('a page of no columns');
        const [styles, links] = r.tables(a.cols * PAGE_MAX);
        const n = r.uv(PAGE_MAX, 'rows');
        if (n > 0 && (a.first < a.oldest || a.first + n - 1 > a.newest)) r.fail(`rows ${a.first} to ${a.first + n - 1} outside ${a.oldest} to ${a.newest}`);
        a.lines = [];
        for (let i = 0; i < n; i++) a.lines.push(r.line(0, a.cols, styles, links));
    } else if (a.kind === Ask.find) {
        const m = r.u8();
        if (m > 1) r.fail(`more ${m}`);
        a.more = m === 1;
        const n = r.uv(HITS_MAX, 'hits');
        a.hits = [];
        for (let i = 0; i < n; i++) {
            const h = { addr: r.uv(ADDR_MAX, 'hit'), x: r.uv(SIDE_MAX - 1, 'hit column'), endAddr: r.uv(ADDR_MAX, 'hit end'), endX: r.uv(SIDE_MAX - 1, 'hit end column') };
            if (h.endAddr < h.addr || h.endAddr - h.addr > HIT_ROWS || (h.endAddr === h.addr && h.endX < h.x)) r.fail('a hit that ends before it begins or goes on too long');
            a.hits.push(h);
        }
    } else {
        r.fail(`answer kind ${a.kind}`);
    }
    if (r.at !== b.length) r.fail(`${b.length - r.at} bytes after the answer`);
    return a;
}

// answerCanon is an answer as one string, the same as the engine's tests' answerCanon.
export function answerCanon(a) {
    const head = `${a.kind} ${a.id} ${a.screen} ${a.layout} ${a.status} ${a.oldest} ${a.newest}`;
    if (a.kind === Ask.page) {
        const lines = a.lines.map((l) => `${l.flags}:${cells(l, a.cols).map((c) => [c.text, c.wide, c.style.attrs, color(c.style.fg), color(c.style.bg), color(c.style.ul), c.link].join('\x1f')).join('\x1e')}`);
        return [head, `${a.cols} ${a.first} ${a.gone}`, ...lines].join('\n');
    }
    return [head, `${a.more ? 1 : 0}`, ...a.hits.map((h) => `${h.addr}:${h.x}-${h.endAddr}:${h.endX}`)].join('\n');
}
