// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The terminal frame drawing the row stream (rows.js, draw.js) in place of
// xterm.js's screen, behind a switch for developers that nothing shows: in a
// browser where localStorage holds lem.term.rows.v1 = on, the frame's SYN
// asks for frames, and where the engine answers that it sends them, the rows
// are drawn here. Anywhere else, and for a stream whose engine does not offer
// them, the terminal is xterm.js's as it was.
//
// Keys still go through xterm.js: its hidden text field, with every rule
// term.js has for phones, the key bar, IME and paste, and the focus guard's
// gate before it all. The modes a program set, which change what a key
// sends, arrive in each frame and are set on xterm.js here, so it encodes
// keys as it does for the byte stream. The mouse, when a program reads it,
// is reported from here (draw-input.js), as xterm.js would report it.

import { Ask, CopyAssembler, decodeAnswer, encodeAck, encodeAsk, FrameAssembler, HistoryStatus, Line, Modes, RowsError, TAG_FRAMES, TAG_FRAMES_ACK, TAG_HISTORY, writeText } from './rows.js';
import { RowRenderer, wholeCell } from './draw.js';
import { DEFAULT_THEME } from './draw-cells.js';
import { mouseReport, wheelKeys } from './draw-input.js';
import { linkAt } from './draw-text.js';

export const ROWS_KEY = 'lem.term.rows.v1';
// On a Mac, Option over a program that reads the mouse selects, as xterm.js's option says.
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform);
// As xterm.js tells Linux: by the platform, Android's among them.
const LINUX = typeof navigator !== 'undefined' && navigator.platform.indexOf('Linux') >= 0;
// A program's copy and the bell, on a stream of frames.
const TAG_COPY = 12, TAG_BELL = 13;
// The page's default colours and palette, for the machine's answers to OSC 10, 11, 12 and 4.
export const TAG_FRAMES_COLOURS = 14;
// How long a copy or a bell waits for the frame of its output, at most.
const HOLD_MS = 50;
// A copy one byte past what term.js takes, in base64: what it says no to with its own word.
const TOO_LONG_B64 = Math.ceil((100 * 1024 + 1) / 3) * 4;
let tooLongCopy = null;
// What is held for xterm.js at most, in characters: a few of the longest copies. Past it, what
// is held goes at once.
const HELD_MAX = 4 * (TOO_LONG_B64 + 16);
// The hits of a find kept at most: what an engine reports at most (screen.findHitsMax).
const FIND_HITS_MAX = 1000;
// A row of nothing, for the page's own words (note).
const BLANK = new Line(0, 0, new Uint8Array(0), [], []);

export function rowsWanted(storage) {
    try {
        return storage?.getItem(ROWS_KEY) === 'on';
    } catch (e) {
        return false;
    }
}

// synFrames says whether a terminal stream's SYN reply says it carries frames, of a version
// this reads.
export function synFrames(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.frames !== null && typeof v.frames === 'object' && v.frames.v === 1;
    } catch (e) {
        return false;
    }
}

// synColours says whether a stream's SYN reply asks for the page's colours (tag 14): an
// owner's stream on an engine that answers colour queries from them; a view's never does.
export function synColours(payload) {
    try {
        const v = JSON.parse(new TextDecoder().decode(payload));
        return v !== null && typeof v === 'object' && v.colours === true;
    } catch (e) {
        return false;
    }
}

export { TAG_FRAMES, TAG_FRAMES_ACK };

// The sequences that set on xterm.js each mode a frame carries and its keys
// depend on.
const MODE_SEQ = [
    [Modes.cursorKeys, '\x1b[?1h', '\x1b[?1l'],
    [Modes.keypad, '\x1b=', '\x1b>'],
    [Modes.bracketedPaste, '\x1b[?2004h', '\x1b[?2004l'],
    [Modes.focusReports, '\x1b[?1004h', '\x1b[?1004l'],
    // Which screen shows: xterm.js turns a wheel or a drag on the alternate one into cursor keys.
    [Modes.altScreen, '\x1b[?1049h', '\x1b[?1049l'],
];

const MOUSE_OFF = '\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l';
const MOUSE_TRACK = ['', '\x1b[?9h', '\x1b[?1000h', '\x1b[?1002h', '\x1b[?1003h'];
const MOUSE_FORMAT = ['', '\x1b[?1005h', '\x1b[?1015h', '\x1b[?1006h', '\x1b[?1006h'];

// rowsBuffer answers the part of xterm.js's buffer API term.js reads (a cell's characters and
// width, a line's text, the cursor, which screen), from the rows.
function rowsBuffer(r) {
    const cell = (i, tail, wide) => ({ getChars: () => (tail ? '' : r.cells.text(i).trim() === '' ? '' : r.cells.text(i)), getWidth: () => (tail ? 0 : wide ? 2 : 1) });
    const active = {
        get type() {
            return (r.view.modes & Modes.altScreen) !== 0 ? 'alternate' : 'normal';
        },
        viewportY: 0,
        baseY: 0,
        get length() {
            return r.view.rows;
        },
        get cursorX() {
            return r.view.cursor.x;
        },
        get cursorY() {
            return r.view.cursor.y;
        },
        getLine(y) {
            const c = r.cells;
            if (y < 0 || y >= c.rows) return undefined;
            return {
                isWrapped: (c.rowFlags[y] & 2) !== 0,
                length: c.cols,
                getCell: (x) => {
                    if (x < 0 || x >= c.cols) return undefined;
                    const i = y * c.cols + x, f = c.flags[i];
                    return cell(i, (f & 2) !== 0, (f & 1) !== 0);
                },
                translateToString: (trim) => {
                    const t = c.rowText(y);
                    return trim ? t.replace(/\s+$/, '') : t;
                },
            };
        },
    };
    return { active, normal: active, alternate: active };
}

// lineSgr is a row as text with SGR, as tmux's history pages are: each line from the default
// attributes, its blanks at the end left out, ended by a newline unless the row goes on in the
// next (wrapped): a line the program wrote is one line of the history, however long.
function lineSgr(line) {
    const dec = new TextDecoder();
    const runs = [];
    for (const run of line.runs) {
        const st = run.style, p = ['0'];
        const a = st.attrs;
        if (a & 1) p.push('1');
        if (a & 4) p.push('2');
        if (a & 2) p.push('3');
        if ((a >> 8) & 7) p.push('4');
        if (a & 16) p.push('7');
        if (a & 32) p.push('8');
        if (a & 64) p.push('9');
        const col = (c, base, bright, ext) => {
            if (c === null) return;
            if (c.tag === 1) p.push(c.r < 8 ? String(base + c.r) : c.r < 16 ? String(bright + c.r - 8) : `${ext};5;${c.r}`);
            else p.push(`${ext};2;${c.r};${c.g};${c.b}`);
        };
        col(st.fg, 30, 90, 38);
        col(st.bg, 40, 100, 48);
        // The cells' marks: an empty cell is a blank; the others mark characters already in place.
        const b = run.text.filter((c) => c > 3 || c === 0).map((c) => (c === 0 ? 0x20 : c));
        runs.push([`\x1b[${p.join(';')}m`, dec.decode(b)]);
    }
    const wrapped = (line.flags & 1) !== 0;
    // Blanks at the end of a line that ends here are no part of it, as in tmux's pages; those of
    // a styled run (a coloured background) are.
    while (!wrapped && runs.length > 0 && runs.at(-1)[0] === '\x1b[0m') {
        const t = runs.at(-1)[1].replace(/ +$/, '');
        if (t !== '') {
            runs.at(-1)[1] = t;
            break;
        }
        runs.pop();
    }
    return `${runs.map(([sgr, t]) => sgr + t).join('')}\x1b[0m${wrapped ? '' : '\n'}`;
}

// findOnScreen is where needle is on the screen's rows, a line wrapped over rows read as one,
// newest (lowest) first, as the machine answers: {addr: row, x, endAddr, endX}, ends taken in.
function findOnScreen(cells, needle) {
    const hits = [];
    if (needle === '') return hits;
    const cols = cells.cols, map = new Array(cols);
    for (let y0 = 0; y0 < cells.rows;) {
        let y1 = y0;
        while (y1 < cells.rows - 1 && (cells.rowFlags[y1] & 1) !== 0) y1++;
        // The line's text, and for each of its characters the cell it begins in.
        let text = '';
        const at = [];
        for (let y = y0; y <= y1; y++) {
            const t = cells.rowText(y, 0, cols, map);
            for (let x = 0; x < cols; x++) {
                const end = x + 1 < cols ? map[x + 1] : t.length;
                for (let k = map[x]; k < end; k++) at[text.length + k] = [y, x];
            }
            text += t;
        }
        for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
            const [ay, ax] = at[i], [by, bx] = at[i + needle.length - 1];
            hits.push({ addr: ay, x: ax, endAddr: by, endX: bx });
        }
        y0 = y1 + 1;
    }
    return hits.reverse();
}

export class RowsView {
    // term: the xterm.js Terminal; el: its element; send(tag, bytes): the
    // stream's gate; hooks: title(s), status(s), links {hover, leave,
    // activate, takes(event)}, sized(cols, rows) for a view, say(text), shown() after each
    // frame is drawn, drawn(hidden) then too, while term.js times one, painted() after each draw.
    constructor({ term, el, send, hooks }) {
        this.term = term;
        this.el = el;
        this.send = send;
        this.hooks = hooks;
        this.asm = new FrameAssembler();
        this.r = null;
        this.linkPressed = false;
        this.modes = -1;
        this.mouseMode = 0;
        this.title = null;
        this.status = null;
        this.view = false;
        this.saved = null;
        this.lastDraw = 0;
        this.drawMs = 16;
    }

    get on() {
        return this.r !== null;
    }

    /** The rows' cell where xterm.js's is c. */
    cellIn(c) {
        const { width, height } = wholeCell(c, this.r.m0.scale);
        return { width: width / this.r.m0.scale, height: height / this.r.m0.scale };
    }

    /** What edges.js draws round the rows. */
    edges() {
        const { cells: c, m, view } = this.r;
        return {
            cols: c.cols, rows: c.rows, width: c.cols * m.cw / m.scale, height: c.rows * m.ch / m.scale,
            colour: (x, y) => c.bg[y * c.cols + x], base: c.reverse ? c.theme.fg : c.theme.bg,
            alternate: (view.modes & Modes.altScreen) !== 0,
        };
    }

    // ask is the SYN's member asking for frames: from the frame held, so that a stream
    // opened again builds on it.
    ask() {
        // Under the page's own words, the machine's frame is the one kept aside.
        const v = this.noted ?? this.r?.view;
        return { v: [1], ...(v && v.seq > 0 ? { from: { epoch: v.epoch, seq: v.seq } } : {}) };
    }

    // tellColours sends the page's default foreground, background and cursor colour and its 16
    // palette colours (tag 14, nineteen RGB triples): the machine answers a program's OSC 10,
    // 11, 12 and 4 with them, as xterm.js answers on the byte stream, so a program that picks
    // light or dark by them picks the same. Sent as a stream of frames opens, and again should
    // the theme change; a view never sends it, as it types nothing.
    tellColours() {
        if (this.view || !this.wantsColours) return;
        const t = this.term.options.theme ?? {};
        const rgb = (c, d) => (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? parseInt(c.slice(1), 16) : parseInt(d.slice(1), 16));
        const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
            'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
        const all = [rgb(t.foreground, DEFAULT_THEME.foreground), rgb(t.background, DEFAULT_THEME.background), rgb(t.cursor, DEFAULT_THEME.cursor),
            ...names.map((n, i) => rgb(t[n], DEFAULT_THEME.ansi[i]))];
        const b = new Uint8Array(3 * all.length);
        all.forEach((c, i) => {
            b[3 * i] = (c >> 16) & 255;
            b[3 * i + 1] = (c >> 8) & 255;
            b[3 * i + 2] = c & 255;
        });
        this.send(TAG_FRAMES_COLOURS, b);
    }

    // start draws the rows over xterm.js's screen, for a stream of frames.
    start(view, colours = false) {
        this.wantsColours = colours && !view;
        // What the stream before was cut in the middle of never goes on in this one.
        this.asm = new FrameAssembler();
        this.copies = null;
        this.answers = null;
        // A stream opened again goes on from the rows held: the engine builds on them.
        if (this.r !== null && this.view === view) {
            // The page forgot the title and the state while the connection was down: the next
            // frame tells them again, whether or not they changed.
            this.title = null;
            this.status = null;
            // term.js reset xterm.js as the stream opened: the program's modes, which change what
            // a key, a paste and the mouse send, are set on it again from the rows held, now and
            // not at the next frame.
            this.modes = -1;
            this.mouseMode = -1;
            if (this.r.view.seq > 0) this.setModes(this.r.view);
            this.tellColours();
            return;
        }
        this.stop();
        this.view = view;
        const term = this.term;
        // Inside xterm.js's element, over its screen: what is pressed there is pressed on the terminal.
        const r = new RowRenderer(term.element ?? this.el, {
            fontFamily: term.options.fontFamily,
            fontSize: term.options.fontSize,
            onDrawn: (seq, hidden) => this.drawn(seq, hidden),
            onSelect: (text) => this.selected(text),
            onLayout: () => this.hooks.layout?.(),
            onPainted: () => this.hooks.painted?.(),
            // term.js lays its paste layer over the grid: a mouse on it is on the rows.
            events: term.element ?? undefined,
            // A cursor blinks when the program asks, as xterm.js's does.
            blink: true,
            links: this.hooks.links,
            copy: false,
            // xterm.js's cell, so the grid is the one its fit gives: tabs that share a terminal's
            // size may draw it either way. Its dimensions are not public; without them, our own.
            cell: () => term._core?._renderService?.dimensions?.css?.cell ?? null,
        });
        const s = r.root.style;
        s.position = 'absolute';
        s.left = '0';
        s.top = '0';
        s.zIndex = '3';
        // The keys stay in xterm.js's field: a click on the rows gives it the focus.
        // Not focusable at all: a click would take the focus from the field to it.
        r.root.removeAttribute('tabindex');
        r.root.addEventListener('pointerdown', () => term.focus(), true);
        // A press on an element that takes no focus would leave the field for the page: kept.
        r.root.addEventListener('mousedown', (e) => {
            e.preventDefault();
            term.focus();
        });
        // On xterm.js's element, which holds the rows and term.js's paste layer over them: what
        // is pressed on either is pressed on the terminal. Gone with the rows.
        const pt = term.element ?? r.root;
        this.ac = new AbortController();
        const opt = { capture: true, signal: this.ac.signal };
        pt.addEventListener('pointerdown', (e) => this.mouse(e, 'down'), opt);
        pt.addEventListener('pointerup', (e) => this.mouse(e, 'up'), opt);
        pt.addEventListener('pointermove', (e) => this.mouse(e, 'move'), opt);
        r.root.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
        // xterm.js knows the program's mouse mode (term.js reads it there) and would report the
        // mouse too: its own events stop at the rows while the program has the mouse.
        for (const t of ['mousedown', 'mousemove', 'mouseup']) {
            pt.addEventListener(t, (e) => {
                if (!this.view && (r.view.mouse & 7) !== 0 && !e.shiftKey && !(MAC && e.altKey)) e.stopPropagation();
            }, opt);
        }
        // xterm.js's right-click puts its own selection in its field, under the pointer, for the
        // browser's menu to copy: after it (its listener came first), the rows' selection.
        // The field stays under the pointer after it (xterm.js leaves it there), and would take the
        // presses on its square that are the rows': it takes the pointer only for the menu, whose
        // target the browser finds once the event is over.
        const ta = term.textarea;
        if (ta) {
            this.taPointer = ta.style.pointerEvents;
            ta.style.pointerEvents = 'none';
        }
        term.element?.addEventListener('contextmenu', this.onMenu = () => {
            if (!ta) return;
            if (r.hasSelection()) {
                ta.value = r.getSelection();
                ta.select();
            }
            ta.style.pointerEvents = 'auto';
            setTimeout(() => {
                if (this.r === r) ta.style.pointerEvents = 'none';
            }, 0);
        });
        term.textarea?.addEventListener('focus', this.onFocus = () => r.setFocused(true));
        term.textarea?.addEventListener('blur', this.onBlur = () => r.setFocused(false));
        r.setFocused(document.activeElement === term.textarea);
        // xterm.js's drawing is hidden, not its text field: a hidden field takes no focus, and
        // the IME's composition shows from it.
        this.hidden = [];
        for (const c of term.element?.querySelector('.xterm-screen')?.children ?? []) {
            // term.js's paste layer lives there too, over the grid: it stays.
            if (c.classList.contains('xterm-helpers') || c.classList.contains('lem-paste-layer')) continue;
            this.hidden.push([c, c.style.visibility]);
            c.style.visibility = 'hidden';
        }
        // Selection and copying are the rows' own: term.js asks xterm.js's methods.
        this.saved = { hasSelection: term.hasSelection, getSelection: term.getSelection, clearSelection: term.clearSelection, selectAll: term.selectAll };
        term.hasSelection = () => r.hasSelection();
        term.getSelection = () => r.getSelection();
        term.clearSelection = () => r.clearSelection();
        term.selectAll = () => r.selectAll();
        // term.js reads the cells under a finger and selects by xterm.js's API: answered from the rows.
        term.select = (col, row, length) => {
            const cols = r.view.cols, a = row * cols + col, b = a + Math.max(1, length) - 1;
            r.select(a % cols, Math.floor(a / cols), b % cols, Math.floor(b / cols));
        };
        const buffer = rowsBuffer(r);
        Object.defineProperty(term, 'buffer', { configurable: true, get: () => buffer });
        this.r = r;
        // The grid's box is xterm.js's screen's at once, before the frame of a new size comes:
        // the page lays out by it, and the rows are drawn into it.
        this.boxed = term.onResize(() => this.box());
        // xterm.js lets its selection go at what a person types or pastes: the rows' goes there
        // too, so Ctrl+C after typing interrupts and does not copy. Not at all xterm.js counts
        // as typed: the mouse's reports and its Option-click's cursor keys it makes from the
        // pointer, which is the rows' here, and would end the selection the pointer makes.
        this.typed = term.onKey(() => r.clearSelection());
        for (const t of ['paste', 'input', 'compositionend']) term.textarea?.addEventListener(t, () => r.clearSelection(), { signal: this.ac.signal });
        this.typing = { input: term.input, paste: term.paste };
        const { input, paste } = this.typing;
        term.input = (data, user = true) => {
            if (user) r.clearSelection();
            return input.call(term, data, user);
        };
        term.paste = (data) => {
            r.clearSelection();
            return paste.call(term, data);
        };
        // The rows draw in xterm.js's cell: when term.js changes its font (its own size, a pinch,
        // a view or another window's size drawn smaller), xterm.js lays out again and renders,
        // and the rows take the new cell.
        this.cellWatch = term.onRender(() => {
            const c = term._core?._renderService?.dimensions?.css?.cell;
            if (!c || (c.width === this.cellW && c.height === this.cellH)) return;
            this.cellW = c.width;
            this.cellH = c.height;
            r.setFont(term.options.fontFamily, term.options.fontSize);
        });
        this.box();
        this.modes = -1;
        this.mouseMode = 0;
        this.title = null;
        this.status = null;
        this.tellColours();
    }

    stop() {
        const term = this.term;
        if (this.r === null) return;
        this.flush();
        this.r.dispose();
        this.r = null;
        // The rows kept aside go with the renderer they were drawn by.
        this.noted = null;
        this.boxed?.dispose();
        this.boxed = null;
        this.typed?.dispose();
        this.typed = null;
        this.cellWatch?.dispose();
        this.cellWatch = null;
        term.element?.removeEventListener('contextmenu', this.onMenu);
        this.ac?.abort();
        this.ac = null;
        if (term.textarea) term.textarea.style.pointerEvents = this.taPointer ?? '';
        term.textarea?.removeEventListener('focus', this.onFocus);
        term.textarea?.removeEventListener('blur', this.onBlur);
        for (const [c, v] of this.hidden ?? []) c.style.visibility = v;
        this.hidden = [];
        if (this.saved) {
            for (const k of Object.keys(this.saved)) delete term[k];
            delete term.select;
            delete term.buffer;
            Object.assign(term, this.typing);
            this.saved = null;
        }
        // Modes set for the rows' keys go: the next stream sets its own.
        if (this.modes > 0) term.write(MODE_SEQ.map(([, , off]) => off).join(''));
        if (this.mouseMode !== 0) term.write(MOUSE_OFF);
        this.mouseMode = 0;
        this.modes = -1;
    }

    // data takes a DAT of the stream; false when it is not one of frames. It never throws:
    // term.js returns the DAT's credit after it, and whatever a machine sent, the stream must
    // go on. A DAT not taken is refuse's.
    data(dat) {
        if (this.r === null || dat.length === 0) return false;
        const tag = dat[0];
        if (tag !== TAG_FRAMES && tag !== TAG_COPY && tag !== TAG_HISTORY && tag !== TAG_BELL) return false;
        try {
            this.take(dat);
        } catch (e) {
            this.refuse(tag, e);
        }
        return true;
    }

    // refuse is the one place that says what becomes of a DAT not taken, for whatever reason:
    // a frame, or a piece of one, gives the terminal back to the byte stream, as a frozen
    // screen must never be left; a copy, an answer of history or find, or a bell is dropped
    // with what was gathered of it, and the rows go on. Said in the console once a kind.
    refuse(tag, e) {
        if (tag === TAG_FRAMES) {
            this.asm = new FrameAssembler();
            this.refused(e);
            return;
        }
        if (tag === TAG_COPY) this.copies = null;
        if (tag === TAG_HISTORY) this.answers = null;
        if ((this.warned ??= new Set()).has(tag)) return;
        this.warned.add(tag);
        console.warn(`lem: a message of the row stream was dropped (${e?.message ?? e})`);
    }

    take(dat) {
        if (dat[0] === TAG_COPY) return this.copy(dat);
        if (dat[0] === TAG_HISTORY) return this.answer(dat);
        if (dat[0] === TAG_BELL) {
            // The bell takes today's path: xterm.js's, which term.js listens to.
            this.hold('\x07');
            return true;
        }
        const f = this.asm.push(dat);
        if (f === null) return true;
        // The copies and bells that came ahead of this frame are of the output it shows.
        this.flush();
        this.unnote();
        const r = this.r;
        const cols = r.view.cols, rows = r.view.rows;
        if (!r.apply(f)) throw new RowsError('rows: a frame refused');
        const v = r.view;
        this.hooks.output?.();
        // The other screen shown ends a selection, as xterm.js's buffer switch does.
        if (this.modes >= 0 && ((v.modes ^ this.modes) & Modes.altScreen) !== 0) r.clearSelection();
        this.setModes(v);
        if (v.title !== this.title) {
            this.title = v.title;
            this.hooks.title?.(v.title);
        }
        if (v.status !== this.status) {
            this.status = v.status;
            this.hooks.status?.(v.status);
        }
        if (v.cols !== cols || v.rows !== rows) {
            this.hooks.sized?.(v.cols, v.rows);
            this.box();
        }
        // What a reader of the page may ask beside the text (the mirror has that): the grid,
        // the cursor, which screen. Written only as they change.
        const d = r.root.dataset;
        const grid = `${v.cols}x${v.rows}`, cur = `${v.cursor.x},${v.cursor.y}`, alt = (v.modes & Modes.altScreen) !== 0 ? 'alternate' : 'normal';
        if (d.grid !== grid) d.grid = grid;
        if (d.cursor !== cur) d.cursor = cur;
        if (d.screen !== alt) d.screen = alt;
        return true;
    }

    // setModes sets on xterm.js the modes of the view that changed since it was told: -1, it
    // was told none.
    setModes(v) {
        if (v.mouse !== this.mouseMode) {
            // term.js decides by xterm.js's mouse mode whether a drag scrolls or goes to the
            // program; the reports themselves are made here (mouse()), not by xterm.js.
            this.mouseMode = v.mouse;
            this.term.write(MOUSE_OFF + (MOUSE_TRACK[v.mouse & 7] ?? '') + (MOUSE_FORMAT[(v.mouse >> 3) & 7] ?? ''));
        }
        if (v.modes !== this.modes) {
            let s = '';
            for (const [bit, on, off] of MODE_SEQ) if ((v.modes & bit) !== (this.modes < 0 ? -1 : this.modes & bit)) s += v.modes & bit ? on : off;
            this.modes = v.modes;
            if (s) this.term.write(s);
        }
    }

    box() {
        // The box is the grid drawn: the rows' own cells, whole device pixels, so that a point of
        // the page and a cell agree.
    }

    // History: term.js's history view asks as it does of tmux (an open from the newest line, then
    // pages back, counted in lines read), and is answered in that form, from pages of the rows
    // asked by address. The addresses are the ones the open saw: output that comes while the
    // view is open moves nothing in it. A page is at most 256 rows; the view lets go of none.
    historyAsk(op, snap, from, lines) {
        if (op === 3) {
            this.hist = null;
            return;
        }
        const id = (this.histId = ((this.histId ?? 0) + 1) >>> 0) || (this.histId = 1);
        if (op === 1) {
            // term.js counts its opens, and takes only the answer to the last: an open still
            // unanswered is answered now, as unavailable, and its late answer is not waited for.
            if (this.opening) this.told({ op: 1, snap: 0, total: 0, from: 0, count: 0, flags: 1, text: new Uint8Array(0) });
            this.opening = true;
            this.hist = { snap: (this.histSnap = (this.histSnap ?? 0) + 1), state: 'probe', lines };
            this.asked = { id, op, from: 0, lines, probe: true };
            this.send(TAG_HISTORY, encodeAsk({ kind: Ask.page, id, layout: 0, from: 0, count: 1 }));
            return;
        }
        const h = this.hist;
        if (h === null || h === undefined || h.state !== 'open' || snap !== h.snap) return;
        this.page(id, op, from, lines);
    }

    // told gives term.js's history view an answer; one to an open is the open's only one.
    told(a) {
        if (a.op === 1) this.opening = false;
        this.hooks.history?.(a);
    }

    page(id, op, from, lines) {
        const h = this.hist;
        const end = h.newest - from;
        const count = Math.max(0, Math.min(256, lines, end - h.oldest + 1));
        this.asked = { id, op, from, lines: count, first: end - count + 1 };
        if (count === 0) {
            this.told({ op, snap: h.snap, total: h.newest - h.oldest + 1, from, count: 0, flags: 0, text: new Uint8Array(0) });
            return;
        }
        this.send(TAG_HISTORY, encodeAsk({ kind: Ask.page, id, layout: h.layout, from: end - count + 1, count }));
    }

    answer(dat) {
        // Gathered only while a question is out (a page asked for, or a find not done), and to
        // a frame's bound: pieces nobody asked for are dropped as they come.
        const finding = this.findQ !== null && this.findQ !== undefined && !this.findDone;
        if (!this.asked && !finding) throw new RowsError('rows: an answer nobody asked for');
        const b = (this.answers ??= new FrameAssembler(TAG_HISTORY)).push(dat);
        if (b === null) return true;
        const a = decodeAnswer(b);
        if (a.kind === Ask.find) return this.found(a), true;
        const q = this.asked, h = this.hist;
        if (!q || a.id !== q.id || a.kind !== Ask.page || !h) return true;
        this.asked = null;
        const none = (flags) => this.told({ op: q.op, snap: flags & 4 ? h.snap : 0, total: 0, from: 0, count: 0, flags, text: new Uint8Array(0) });
        if (q.probe) {
            if (a.status === HistoryStatus.unavailable) return none(1), true;
            Object.assign(h, { state: 'open', newest: a.newest, oldest: a.oldest, layout: a.layout, screen: a.screen });
            const id = (this.histId = (this.histId + 1) >>> 0) || (this.histId = 1);
            this.page(id, 1, 0, h.lines);
            return true;
        }
        // Laid out again, another screen, or rows that left: what the view holds is gone.
        if (a.status === HistoryStatus.reflowed || a.screen !== h.screen || a.gone > 0 || a.first !== q.first) return none(4), true;
        // The oldest rows of a page that go on a line begun in an older row are left to the older
        // page, which then has the whole line: the next ask begins where this one's rows end.
        let k = 0;
        if (a.first > h.oldest) while (k < a.lines.length && (a.lines[k].flags & 2) !== 0) k++;
        if (k === a.lines.length) k = 0;
        // The newest row of a page asked for older lines never goes on: its next row began a line.
        const lines = a.lines.slice(k);
        const text = lines.map((l, i) => (i === lines.length - 1 && (l.flags & 1) !== 0 ? `${lineSgr(l)}\n` : lineSgr(l))).join('');
        this.told({
            op: q.op, snap: h.snap, total: h.newest - h.oldest + 1, from: q.from, count: lines.length,
            flags: a.status === HistoryStatus.cut ? 8 : 0, text: new TextEncoder().encode(text),
        });
        return true;
    }

    // Find, on the machine: term.js's find bar asks as it asks xterm.js's search addon, and is
    // answered from the machine's hits, newest first. A hit on the screen is selected; one in
    // the history is counted.
    get searcher() {
        return {
            findNext: (q) => this.find(q, 1),
            findPrevious: (q) => this.find(q, -1),
            clearDecorations: () => this.findStop(),
            onDidChangeResults: () => {},
        };
    }

    find(q, dir) {
        if (this.r === null) return;
        if (q !== this.findQ) {
            this.findStop();
            this.findQ = q;
            this.hits = [];
            this.findIdx = -1;
            this.findDone = false;
            this.findId = (this.histId = ((this.histId ?? 0) + 1) >>> 0) || (this.histId = 1);
            // The alternate screen has no history: the machine's find reads the primary one's,
            // and what a full-screen program shows is here, as xterm.js found it.
            if ((this.r.view.modes & Modes.altScreen) !== 0) {
                this.r.sync();
                this.hits = findOnScreen(this.r.cells, q);
                this.findSpan = { oldest: 0, newest: this.r.cells.rows - 1 };
                this.findDone = true;
                this.findIdx = this.hits.length > 0 ? 0 : -1;
                this.findSelect();
                return;
            }
            try {
                this.send(TAG_HISTORY, encodeAsk({ kind: Ask.find, id: this.findId, layout: this.hist?.layout ?? 0, needle: q }));
            } catch (e) {
                if (!(e instanceof RowsError)) throw e;
                this.findShow();
            }
            return;
        }
        if (this.hits.length === 0) return this.findShow();
        this.findIdx = (this.findIdx + dir + this.hits.length) % this.hits.length;
        this.findSelect();
    }

    found(a) {
        if (a.id !== this.findId || this.findQ === null) return;
        // As many hits as an engine reports at most, the newest; past them the find is over
        // and the machine told to stop, whatever it says.
        this.hits.push(...a.hits.slice(0, Math.max(0, FIND_HITS_MAX - this.hits.length)));
        this.findSpan = { oldest: a.oldest, newest: a.newest };
        if (a.more && this.hits.length < FIND_HITS_MAX) return;
        if (a.more) this.send(TAG_HISTORY, encodeAsk({ kind: Ask.stop, id: this.findId, layout: this.hist?.layout ?? 0 }));
        this.findDone = true;
        this.findIdx = this.hits.length > 0 ? 0 : -1;
        this.findSelect();
    }

    findSelect() {
        const r = this.r, h = this.hits[this.findIdx];
        if (r !== null && h && this.findSpan) {
            const top = this.findSpan.newest - r.view.rows + 1;
            const y0 = h.addr - top, y1 = h.endAddr - top;
            if (y0 >= 0 && y1 < r.view.rows) r.select(h.x, y0, h.endX, y1);
            else r.clearSelection();
        }
        this.findShow();
    }

    findShow() {
        this.hooks.findShow?.({ resultIndex: this.findIdx, resultCount: this.hits?.length ?? 0 });
    }

    findStop() {
        if (this.findQ !== null && this.findQ !== undefined && this.findId) {
            try {
                this.send(TAG_HISTORY, encodeAsk({ kind: Ask.stop, id: this.findId, layout: this.hist?.layout ?? 0 }));
            } catch (e) {
                if (!(e instanceof RowsError)) throw e;
            }
        }
        this.findQ = null;
        this.hits = [];
        this.findIdx = -1;
        this.r?.clearSelection();
    }

    // copy takes a piece of a program's copy; the whole goes to term.js's own handler of OSC 52,
    // as it would come in output, so today's rule decides: the question, the user's grant,
    // focus, the rate, the bound. A copy the machine found too long comes as one past the bound,
    // so the handler says so as it does today. Nothing is answered.
    copy(dat) {
        const c = (this.copies ??= new CopyAssembler()).push(dat);
        if (c === null) return true;
        if (c.tooLong) {
            // One is enough for what is held: term.js says it once, whatever the number.
            if (this.heldTooLong) return true;
            this.hold(tooLongCopy ??= `\x1b]52;c;${'A'.repeat(TOO_LONG_B64)}\x07`);
            this.heldTooLong = true;
            return true;
        }
        const bytes = new TextEncoder().encode(c.text);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        this.hold(`\x1b]52;c;${btoa(bin)}\x07`);
        return true;
    }

    // hold keeps a copy or a bell until the frame of the output it came in, and xterm.js reads
    // them in one write, as it reads them in the byte stream: the rate and the question then
    // see a burst as one, and a decision that comes between them falls where it would there.
    // Output that changed nothing on the screen has no frame: they go a moment after the
    // first was held, however many follow it, and at once past HELD_MAX.
    hold(s) {
        if ((this.heldChars ?? 0) + s.length > HELD_MAX) this.flush();
        (this.held ??= []).push(s);
        this.heldChars = (this.heldChars ?? 0) + s.length;
        this.heldTimer ||= setTimeout(() => this.flush(), HOLD_MS);
    }

    flush() {
        clearTimeout(this.heldTimer);
        this.heldTimer = 0;
        this.heldTooLong = false;
        if (!this.held?.length) return;
        const s = this.held.join('');
        this.held = [];
        this.heldChars = 0;
        this.term.write(s);
    }

    // selected takes a selection made with the mouse. On Linux xterm.js puts it in its field,
    // selected, as the primary selection a middle click pastes; so do the rows.
    selected(text) {
        const t = this.term.textarea;
        if (!LINUX || !t || text === '') return;
        t.value = text;
        t.focus();
        t.select();
    }

    // refused gives the terminal back to the byte stream: a frame past a bound, or not well
    // formed, must never leave a frozen screen. Said in the console, for whoever looks.
    refused(e) {
        console.warn(`lem: the row stream was refused (${e?.message ?? e}); this terminal goes back to the byte stream`);
        this.hooks.fallback?.();
    }

    // note writes the page's own words over the rows as term.js writes them into xterm.js when
    // a stream ends ('\r\n[session ended]\r\n'): at the cursor, a carriage return to the row's
    // start, a line feed to the next row, scrolled up one at the bottom, a row that fills
    // going on in the next. The machine's rows are kept aside: a stream opened again builds
    // on them (ask), and its first frame is read onto them (unnote).
    note(text) {
        const r = this.r;
        if (r === null) return;
        const v = r.view, term = this.term;
        this.noted ??= { epoch: v.epoch, seq: v.seq, cols: v.cols, rows: v.rows, lines: v.lines, cursor: v.cursor };
        // Before any frame the screen is the terminal's size, empty.
        if (v.seq === 0) {
            Object.assign(v, { seq: 1, cols: term.cols, rows: term.rows, lines: new Array(term.rows).fill(BLANK) });
            // Nothing of the machine's to ack.
            r.acked = 1;
        }
        const cols = v.cols, rows = v.rows;
        const lines = v.lines.slice();
        let x = Math.min(v.cursor.x, cols - 1), y = Math.min(v.cursor.y, rows - 1);
        const down = () => {
            if (y < rows - 1) y++;
            else {
                lines.shift();
                lines.push(BLANK);
            }
        };
        for (let i = 0; i < text.length;) {
            const c = text[i];
            if (c === '\r') {
                x = 0;
                i++;
            } else if (c === '\n') {
                down();
                i++;
            } else {
                let j = i;
                while (j < text.length && text[j] !== '\r' && text[j] !== '\n') j++;
                const part = text.slice(i, Math.min(j, i + cols - x));
                const wraps = x + part.length >= cols && i + part.length < j;
                lines[y] = writeText(lines[y], x, part, wraps ? 1 : lines[y].flags & ~1) ?? writeText(BLANK, x, part, wraps ? 1 : 0);
                x += part.length;
                i += part.length;
                if (wraps) {
                    down();
                    x = 0;
                }
            }
        }
        v.lines = lines;
        v.cursor = { ...v.cursor, x: Math.min(x, cols - 1), y };
        r.request();
    }

    // unnote gives the view back the machine's rows, under the page's words, before a frame is
    // read onto them: the words go with the frame's draw, as xterm.js's go as a new session
    // resets it.
    unnote() {
        if (!this.noted || this.r === null) return;
        Object.assign(this.r.view, this.noted);
        // Nothing was acked yet: the machine's first frame must be.
        if (this.noted.seq === 0) this.r.acked = 0;
        this.noted = null;
    }

    drawn(seq, hidden = false) {
        const now = performance.now();
        if (this.lastDraw > 0) this.drawMs = Math.min(1000, now - this.lastDraw);
        this.lastDraw = now;
        // Out of sight, a frame a second is enough: the machine paces frames to the draws acks
        // report.
        if (hidden) this.drawMs = 1000;
        // A view acks nothing: the engine acks a view's frames as it sends them.
        // A view whose rows do not hash to the frame's digest asks for a whole frame.
        if (!this.view) this.send(TAG_FRAMES_ACK, encodeAck(seq, this.drawMs, this.r?.view.wrong === true).subarray(1));
        this.hooks.shown();
        // Set only while term.js waits to time a draw: otherwise nothing is called here.
        this.hooks.drawn?.(hidden);
    }

    // linkAt is the link under a point of the page, or null.
    linkAt(clientX, clientY) {
        if (this.r === null || this.r.view.seq === 0) return null;
        const { x, y } = this.r.cellAt(clientX, clientY);
        return linkAt(this.r.cells, x, y)?.uri ?? null;
    }

    // fit is the grid the element has room for, in the rows' own cell.
    fit() {
        return this.r?.fit(this.el.clientWidth, this.el.clientHeight) ?? null;
    }

    setFont(family, size) {
        this.r?.setFont(family, size);
    }

    // A program that reads the mouse gets its reports, as xterm.js makes
    // them; with Shift held the mouse selects instead.
    mouse(e, kind) {
        const r = this.r;
        if (r === null || this.view || (r.view.mouse & 7) === 0 || e.shiftKey || (MAC && e.altKey)) return;
        // A finger on a layer over the rows is the layer's.
        if (e.pointerType === 'touch' && !r.root.contains(e.target)) return;
        // Its links still show and open, as xterm.js's do over such a program: the rows' own
        // handlers see none of these events.
        if (kind === 'down') {
            r.linkPress(e);
            this.linkPressed = r.linkDown !== null && this.hooks.links?.takes?.(e) === true;
        } else if (kind === 'up') r.linkRelease(e);
        else r.linkHover(e);
        // Pressed on a link with the link's modifier, the mouse is the terminal's until it is let go.
        const own = this.linkPressed;
        if (e.buttons === 0) this.linkPressed = false;
        const { x, y } = r.cellAt(e.clientX, e.clientY);
        const b = own ? null : mouseReport(r.view.mouse, kind, e.button, e.buttons, x, y, e);
        e.stopPropagation();
        if (kind === 'down') {
            e.preventDefault();
            // The release and the drag are the program's too, wherever they end: a right press
            // moves xterm.js's field under the pointer, over the rows.
            try {
                r.root.setPointerCapture?.(e.pointerId);
            } catch (err) {
                // A pointer the browser no longer has (a made-up event): nothing to capture.
            }
        }
        if (b !== null) this.send(0, b);
    }

    // dragKeys sends a drag of steps rows (> 0 the finger down, older lines up) as cursor keys.
    dragKeys(steps) {
        const r = this.r;
        if (r === null || this.view) return;
        const b = wheelKeys(-steps, (r.view.modes & Modes.cursorKeys) !== 0);
        if (b !== null) this.send(0, b);
    }

    // The wheel, as xterm.js 6 takes it. A program that reads presses and releases gets one
    // report an event, and on the alternate screen, which has no history to scroll, a program
    // gets one cursor key an event; either only once the steps gathered (wheelSteps) come to a
    // line. On the primary screen the wheel is term.js's history view's, which takes it before
    // this; there is nothing of the program's to scroll.
    wheel(e) {
        const r = this.r;
        if (r === null || this.view) return;
        const v = r.view;
        // Presses only (X10) take no wheel: xterm.js then treats it as it would with no mouse.
        if ((v.mouse & 7) >= 2) {
            // Every wheel event over a program that takes the wheel is the program's, whether
            // or not it comes to a report: the page under it never scrolls.
            e.preventDefault();
            e.stopPropagation();
            if (e.deltaY === 0 || this.wheelSteps(e) === 0) return;
            // A wheel event's point is moved into the laid-out grid when term.js draws it scaled.
            const { x, y } = r.cellAt(e.clientX, e.clientY, true);
            const b = mouseReport(v.mouse, 'wheel', e.deltaY < 0 ? 64 : 65, 0, x, y, e);
            if (b !== null) this.send(0, b);
            return;
        }
        if ((v.modes & Modes.altScreen) === 0 || e.deltaY === 0) return;
        e.preventDefault();
        e.stopPropagation();
        if (this.wheelSteps(e) === 0) return;
        this.send(0, wheelKeys(e.deltaY < 0 ? -1 : 1, (v.modes & Modes.cursorKeys) !== 0));
    }

    // wheelSteps is the lines an event of the wheel comes to, as xterm.js counts them: none
    // sideways or with Shift; pixels in xterm.js's cell, a trackpad's small steps at a third,
    // the rest kept for the next event; lines as they are; a page the screen's rows. Alt and
    // Ctrl scroll faster by the terminal's own option.
    wheelSteps(e) {
        if (e.deltaY === 0 || e.shiftKey) return 0;
        const o = this.term.options;
        const sens = o.scrollSensitivity ?? 1;
        let n = e.deltaY * (e.altKey || e.ctrlKey ? (o.fastScrollSensitivity ?? 5) * sens : sens);
        if (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL) {
            const core = this.term._core;
            const dev = core?._renderService?.dimensions?.device?.cell?.height;
            const cell = dev ? dev / (core?._coreBrowserService?.dpr ?? (window.devicePixelRatio || 1)) : this.r.m.ch / this.r.m.scale;
            n /= cell;
            if (Math.abs(e.deltaY) < 50) n *= 0.3;
            this.wheelPart = (this.wheelPart ?? 0) + n;
            n = Math.trunc(this.wheelPart);
            this.wheelPart %= 1;
        } else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
            n *= this.r.view.rows;
        }
        return n;
    }
}
