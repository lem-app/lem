// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Lem's terminal renderer: it draws the finished rows the machine sends in
// the row stream (rows.js) and parses no terminal output. A frame read marks
// the rows it changed; the next animation frame draws them, and nothing is
// drawn while nothing changes or while the terminal is out of sight.
//
//   const r = new RowRenderer(el, { fontFamily, fontSize, theme, onDrawn });
//   if (!r.apply(frameBytes)) askForAKeyFrame();   // refused: the view is as it was
//   r.fit()                                         // the columns and rows el has room for
//   r.getSelection(), r.hasSelection(), r.clearSelection(), r.selectAll()
//   r.setTheme(t), r.setFont(family, size), r.setFocused(on), r.dispose()
//
// onDrawn(seq, hidden) comes after a draw that shows frame seq, or as it is
// read while out of sight (hidden): the moment to ask the machine for the next. Drawing is with WebGL 2 where the browser
// gives it, else a 2D canvas, else the page's own text, and moves down that
// list when a context is refused or lost.

import { CursorFlags, frameHead, Modes, RowsError, RowView } from './rows.js';
import { Cells, F } from './draw-cells.js';
import { measure } from './draw-glyphs.js';
import { GLBackend } from './draw-gl.js';
import { Canvas2DBackend } from './draw-2d.js';
import { DOMBackend } from './draw-dom.js';
import { lineAt, linkAt, Mirror, Selection, wordAt } from './draw-text.js';

export const FONT_FAMILY = 'Menlo, Monaco, "DejaVu Sans Mono", monospace';
const ORDER = Object.freeze({ auto: ['webgl', 'dom', 'canvas'], webgl: ['webgl', 'canvas', 'dom'], canvas: ['canvas', 'dom'], dom: ['dom'] });
// The largest canvas drawn at full sharpness: past it a terminal is drawn
// at a lower scale, so a frame naming a huge screen cannot make one that
// fails or takes the device's memory.
const SIDE_MAX = 8192, AREA_MAX = 16 << 20;
// Shorter than iOS's and Android's own long press, so the selection comes first.
const PRESS_MS = 350;
const BLINK_MS = 600;
const CLICK_MS = 500;
// A hidden terminal gives its WebGL context back after this long: a tab switched away and back
// keeps it, and a page of many terminals out of sight holds no context for each.
const RELEASE_MS = 5000;
// A frame read and not drawn this long after is acked as one read out of sight.
const STARVE_MS = 250;
// WebGL that takes longer than drawMs a draw, in script, for windows windows of a second in a
// row, gives way to the next way to draw for the rest of the page's life.
const SLOW = Object.freeze({ window: 1000, windows: 3, drawMs: 40 });
// A grid that takes less of the device's screen than take draws with the page's rows; one
// drawn with WebGL keeps it down to leave. By its share of the screen, which every frame can
// read alone: a page shows few terminals so large, so few contexts (the browser's bound is 16),
// and a terminal alone on a phone is on WebGL, which drew 8 to 10 ms sooner to the screen there;
// the keyboard opening halves its height at most, and does not switch it.
const SMALL = Object.freeze({ take: 1 / 6, leave: 1 / 12 });
// On a Mac Option selects over a program that reads the mouse, as Shift does elsewhere.
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform);

// markRows marks the rows of cells a to b (not included) as drawn over.
function markRows(d, cols, a, b) {
    if (a < 0 || b <= a) return;
    for (let y = Math.floor(a / cols); y <= Math.floor((b - 1) / cols) && y < d.length; y++) d[y] |= 2;
}

/** A cell of CSS pixels in whole device pixels, never larger. */
export const wholeCell = (c, scale) => ({
    width: Math.max(1, Math.floor(c.width * scale + 1e-6)), height: Math.max(1, Math.floor(c.height * scale + 1e-6)),
});

export class RowRenderer {
    constructor(el, opts = {}) {
        this.opts = {
            fontFamily: FONT_FAMILY, fontSize: 14, theme: {}, renderer: 'auto', preserve: false, caveat: undefined,
            blink: false, mirror: true, copy: true, onDrawn: null, links: null, ...opts,
        };
        this.el = el;
        this.view = new RowView();
        this.cells = new Cells(this.opts.theme);
        const root = document.createElement('div');
        root.className = 'lem-rows';
        root.tabIndex = 0;
        const s = root.style;
        s.position = 'relative';
        s.outline = 'none';
        s.overflow = 'hidden';
        s.touchAction = 'none';
        s.userSelect = 'none';
        s.webkitUserSelect = 'none';
        el.append(root);
        this.root = root;
        this.surface = null; // the canvas, or the DOM rows' box
        this.backend = null;
        this.failed = new Set();
        this.dirty = new Uint8Array(0);
        // How the rows changed since the last draw, over every sync between: the backends hold
        // what they drew, and a cells' note says only what its own update changed.
        this.change = new Uint8Array(0);
        this.src = new Int16Array(0);
        this.all = true;
        this.scheduled = false;
        this.visible = true;
        this.focused = false;
        this.blinkOn = true;
        this.blinkTimer = 0;
        this.sel = new Selection();
        this.hover = null;
        this.resting = null;
        this.drawnOv = { curY: -1, sel0: -1, sel1: -1, hover0: -1, hover1: -1 };
        this.ov = { cursor: { x: 0, y: 0, shape: -1, w: 1 }, cursorColor: 0, cursorText: 0, sel0: -1, sel1: -1, selColor: 0, selAlpha: 0, hover0: -1, hover1: -1 };
        this.stats = { frames: 0, draws: 0, refused: 0, fallbacks: 0, lastMs: 0 };
        this.mirror = this.opts.mirror ? new Mirror(root) : null;
        this.acked = 0;
        this.colours = null;
        this.rebuild = false;
        this.keyFrame = false;
        this.frameCb = (t) => this.frame(t);
        this.starve = 0;
        this.metrics();
        this.layout();
        this.listen();
    }

    // metrics measures the font at the device's pixel ratio, or below it
    // when the grid would make too large a canvas.
    metrics() {
        const dpr = Math.max(1, Math.min(4, window.devicePixelRatio || 1));
        const { fontFamily, fontSize } = this.opts;
        let m = this.sized(measure(fontFamily, fontSize, dpr));
        this.m0 = m;
        const cols = Math.max(1, this.view.cols), rows = Math.max(1, this.view.rows);
        const over = (m) => Math.min(1, SIDE_MAX / (cols * m.cw), SIDE_MAX / (rows * m.ch), Math.sqrt(AREA_MAX / (cols * m.cw * rows * m.ch)));
        // The cell is whole pixels, so a smaller scale can round to a cell
        // that is still too large: smaller again until it is not.
        for (let k = over(m), scale = dpr; k < 1 && scale > 0.05;) {
            scale = Math.max(0.05, scale * Math.min(k, 0.95));
            m = this.sized(measure(fontFamily, fontSize, scale));
            k = over(m);
        }
        this.m = m;
        this.dpr = dpr;
    }

    // sized takes the cell from opts.cell (CSS pixels), where another terminal of the same
    // element and font must have the same grid: whole device pixels, never larger, the font's
    // box in the middle of it.
    sized(m) {
        const c = this.opts.cell?.();
        if (!c || !(c.width > 0) || !(c.height > 0)) return m;
        const { width: cw, height: ch } = wholeCell(c, m.scale);
        const box = m.ch, shift = Math.round((ch - box) / 2);
        const baseline = m.baseline + shift;
        const line = Math.max(1, Math.round(ch / 17));
        return { ...m, cw, ch, baseline, line, ulTop: Math.min(ch - 2 * line, baseline + line), strikeTop: Math.max(0, m.strikeTop + shift) };
    }

    // layout sizes the surface to the grid, choosing a way to draw first.
    layout() {
        const cols = Math.max(1, this.view.cols || 1), rows = Math.max(1, this.view.rows || 1);
        if (this.backend === null && this.parked) {
            // Out of sight with no context: the box keeps the grid's size, and a way to draw is
            // chosen when it is seen.
            this.root.style.width = `${(cols * this.m.cw) / this.m.scale}px`;
            this.root.style.height = `${(rows * this.m.ch) / this.m.scale}px`;
            this.dirty = new Uint8Array(rows);
            this.all = true;
            return;
        }
        if (this.backend === null) this.choose();
        const m = this.m;
        if (this.surface instanceof HTMLCanvasElement) {
            this.surface.width = cols * m.cw;
            this.surface.height = rows * m.ch;
            this.surface.style.width = `${(cols * m.cw) / m.scale}px`;
            this.surface.style.height = `${(rows * m.ch) / m.scale}px`;
        }
        this.root.style.width = `${(cols * m.cw) / m.scale}px`;
        this.root.style.height = `${(rows * m.ch) / m.scale}px`;
        this.backend.layout(cols, rows, m);
        this.dirty = new Uint8Array(rows);
        this.all = true;
        this.request();
        // What lies over the grid (a history view) follows its box.
        this.opts.onLayout?.();
    }

    // choose takes the first way to draw, in the order asked for, that the
    // browser gives and that has not failed here.
    choose() {
        let order = ORDER[this.opts.renderer] ?? ORDER.auto;
        // WebKit at 2 pixels to the CSS pixel on a phone's width: the page's own rows drew more
        // whole-screen updates than WebGL (147 against 138 of 180 at 45x40, software GL).
        const webkit = typeof navigator !== 'undefined' && navigator.vendor === 'Apple Computer, Inc.';
        const dpr = window.devicePixelRatio || 1;
        if (this.opts.renderer === 'auto' && webkit && dpr >= 2 && dpr < 3 && (this.el.clientWidth || window.innerWidth) <= 600) order = ['dom', 'webgl', 'canvas'];
        // A small grid draws with the page's rows: they cost a few MB where a WebGL context costs
        // tens, and a page of many terminals would pass the browser's bound of contexts (16 in
        // Chromium) and lose the oldest. A frame decides by its own size alone: frames share
        // nothing. Past the bound a lost context still gives way to the rows.
        if (this.opts.renderer === 'auto' && this.small()) order = ['dom', 'canvas'];
        for (const kind of order) {
            if (this.failed.has(kind)) continue;
            try {
                let b;
                if (kind === 'dom') {
                    b = new DOMBackend(this.root);
                    this.surface = b.box;
                } else {
                    const c = document.createElement('canvas');
                    c.style.display = 'block';
                    c.setAttribute('aria-hidden', 'true');
                    // Left to choose, WebGL only where the browser does not call it slow:
                    // software GL in Chromium draws fast and shows the frame late.
                    const caveat = this.opts.caveat ?? this.opts.renderer === 'auto';
                    b = kind === 'webgl' ? new GLBackend(c, { preserve: this.opts.preserve, caveat, desynchronized: this.opts.desynchronized === true }) : new Canvas2DBackend(c);
                    c.addEventListener('webglcontextlost', (e) => {
                        e.preventDefault();
                        this.lose(kind);
                    });
                    this.root.prepend(c);
                    this.surface = c;
                }
                this.backend = b;
                this.root.dataset.renderer = kind;
                return;
            } catch (e) {
                this.failed.add(kind);
            }
        }
        throw new Error('draw: no way to draw');
    }

    // small says whether the grid is too small for WebGL to pay; between the two bounds, what
    // it draws with now stays, so a resize back and forth does not switch each time.
    small() {
        if (this.view.seq === 0) return false;
        const m = this.m, sw = screen?.width || window.innerWidth, sh = screen?.height || window.innerHeight;
        const area = ((Math.max(1, this.view.cols) * m.cw) / m.scale) * ((Math.max(1, this.view.rows) * m.ch) / m.scale);
        const share = area / Math.max(1, sw * sh);
        // The way chosen before the first frame said a size is no way kept.
        return this.backend?.kind === 'webgl' && this.stats.draws > 0 ? share < SMALL.leave : share < SMALL.take;
    }

    // resize changes the way to draw when the grid crossed a bound: the new one draws at once,
    // before the page is painted, so no frame shows an empty grid.
    restyle() {
        if (this.opts.renderer !== 'auto' || this.backend === null) return false;
        const want = this.small() ? 'dom' : 'webgl';
        if (this.backend.kind === want || (want === 'webgl' && this.failed.has('webgl'))) return false;
        if (want === 'dom' && this.backend.kind !== 'webgl') return false;
        const old = this.backend, surface = this.surface;
        this.backend = null;
        this.surface = null;
        this.layout();
        try {
            old.dispose();
        } catch (e) {
        }
        if (surface instanceof HTMLCanvasElement) surface.remove();
        this.scheduled = false;
        this.frame();
        return true;
    }

    // lose drops a way to draw that failed for the next one, and draws again.
    lose(kind) {
        if (this.backend === null || this.backend.kind !== kind) return;
        this.failed.add(kind);
        this.stats.fallbacks++;
        try {
            this.backend.dispose();
        } catch (e) {
        }
        if (this.surface instanceof HTMLCanvasElement) this.surface.remove();
        this.backend = null;
        this.surface = null;
        this.layout();
    }

    // parkCheck gives a hidden terminal's WebGL context back after RELEASE_MS, and takes a way
    // to draw again as it is seen, with every row drawn anew.
    parkCheck() {
        const hidden = !this.visible || document.visibilityState === 'hidden';
        clearTimeout(this.parkTimer);
        this.parkTimer = 0;
        if (hidden) {
            if (this.backend?.kind === 'webgl') this.parkTimer = setTimeout(() => this.park(), RELEASE_MS);
            return;
        }
        if (this.parked) {
            this.parked = false;
            this.layout();
        }
    }

    park() {
        this.parkTimer = 0;
        if (this.visible && document.visibilityState !== 'hidden') return;
        if (this.backend === null || this.backend.kind !== 'webgl') return;
        try {
            this.backend.dispose();
        } catch (e) {
        }
        if (this.surface instanceof HTMLCanvasElement) this.surface.remove();
        this.backend = null;
        this.surface = null;
        this.parked = true;
        delete this.root.dataset.renderer;
    }

    // slowCheck counts a WebGL draw that took ms, and gives WebGL up when it is slow for long.
    slowCheck(ms, now) {
        if (this.backend?.kind !== 'webgl') return;
        const w = (this.slow ??= { start: now, ms: 0, n: 0, run: 0 });
        if (now - w.start >= SLOW.window) {
            if (w.n > 0) w.run = w.ms / w.n > SLOW.drawMs ? w.run + 1 : 0;
            Object.assign(w, { start: now, ms: 0, n: 0 });
            if (w.run >= SLOW.windows) {
                this.root.dataset.gpu = 'slow';
                this.lose('webgl');
                return;
            }
        }
        w.ms += ms;
        w.n++;
    }

    get kind() {
        return this.backend?.kind ?? null;
    }

    listen() {
        const ac = new AbortController();
        this.ac = ac;
        const on = (t, type, fn, o = {}) => t.addEventListener(type, fn, { signal: ac.signal, ...o });
        if (typeof IntersectionObserver === 'function') {
            this.io = new IntersectionObserver((es) => {
                for (const e of es) this.visible = e.isIntersecting;
                if (this.visible) this.request();
                this.blink();
                this.parkCheck();
            });
            this.io.observe(this.root);
        }
        on(document, 'visibilitychange', () => {
            if (document.visibilityState === 'visible') this.request();
            this.blink();
            this.parkCheck();
        });
        // A new pixel ratio (the page zoomed, the window to another screen)
        // or a font that came in late changes the cell.
        const watchRatio = () => {
            const q = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
            on(q, 'change', () => {
                this.refit();
                watchRatio();
            }, { once: true });
        };
        watchRatio();
        if (document.fonts) {
            on(document.fonts, 'loadingdone', () => this.refit());
            document.fonts.load(`${this.opts.fontSize}px ${this.opts.fontFamily}`).then(() => this.refit(), () => {});
        }
        on(this.root, 'focus', () => this.setFocused(true));
        on(this.root, 'blur', () => this.setFocused(false));
        // The pointer, on the rows or on what a page lays over them (opts.events, an element
        // holding both): a mouse there is the rows'; a finger only on the rows themselves, as a
        // layer over them has its own touch.
        const pt = this.opts.events ?? this.root;
        const mine = (e) => e.pointerType !== 'touch' || this.root.contains(e.target);
        on(pt, 'pointerdown', (e) => mine(e) && this.down(e));
        on(pt, 'pointermove', (e) => mine(e) && this.move(e));
        on(pt, 'pointerup', (e) => mine(e) && this.up(e));
        on(pt, 'pointercancel', () => this.cancelPress());
        on(pt, 'pointerleave', () => {
            this.resting = null;
            this.setHover(null);
        });
        if (this.opts.copy) {
            on(document, 'copy', (e) => {
                if (!this.hasSelection() || !e.clipboardData || !this.root.contains(document.activeElement)) return;
                e.clipboardData.setData('text/plain', this.getSelection());
                e.preventDefault();
            });
        }
    }

    // refit measures again and, if the cell changed, lays out and draws anew.
    refit() {
        const was = this.m;
        this.metrics();
        if (was && was.cw === this.m.cw && was.ch === this.m.ch && was.px === this.m.px && was.baseline === this.m.baseline) return;
        this.layout();
    }

    // apply reads one frame of the row stream. False: the frame was refused
    // and the view is as it was; the connection asks for a key frame. The
    // cells are brought to the view when they are next drawn, so frames
    // that come faster than the screen draws cost only their reading.
    apply(frame) {
        let changed;
        try {
            // Every frame of a screen has a number of its own, past the last: one that is not
            // was made for another reader or replayed, and is refused as any frame not well formed.
            const h = frameHead(frame);
            if (h !== null && this.view.seq !== 0 && h.epoch === this.view.epoch && h.seq <= this.view.seq) {
                throw new RowsError(`rows: frame ${h.seq} after ${this.view.seq}`);
            }
            changed = this.view.apply(frame);
        } catch (e) {
            if (e instanceof RowsError) {
                this.stats.refused++;
                return false;
            }
            throw e;
        }
        this.stats.frames++;
        if (changed === null) this.keyFrame = true;
        // Out of sight nothing is drawn, but the cells and the screen reader's text keep up, and
        // the frame is taken: the machine sends no more until it is, and the title, the state
        // and a program's question for the person come in frames.
        if (!this.visible || document.visibilityState === 'hidden') {
            this.sync();
            this.acked = this.view.seq;
            this.opts.onDrawn?.(this.view.seq, true);
        } else if (this.starve === 0) {
            // A page in a frame set to display: none gets no animation frame and is told of no
            // change in sight: a frame not drawn soon is taken as out of sight.
            this.starve = setTimeout(() => {
                this.starve = 0;
                if (!this.scheduled || this.acked === this.view.seq) return;
                this.sync();
                this.acked = this.view.seq;
                this.opts.onDrawn?.(this.view.seq, true);
            }, STARVE_MS);
        }
        this.request();
        return true;
    }

    // sync brings the cells to the view and marks the rows that changed.
    sync() {
        const v = this.view, cells = this.cells;
        // Colours a program set go over the theme, and every row is built again in them.
        if (v.colours !== undefined && v.colours !== this.colours) {
            this.colours = v.colours;
            cells.setTheme(this.opts.theme, v.colours);
            this.rebuild = true;
        }
        const resized = v.cols !== cells.cols || v.rows !== cells.rows;
        const all = cells.update(v, this.rebuild);
        this.rebuild = false;
        if (resized) {
            this.sel.clear();
            this.metrics();
            if (!this.restyle()) this.layout();
        }
        const d = this.dirty, change = cells.change;
        if (all) this.all = true;
        else for (let y = 0; y < d.length; y++) if (change[y] !== 0) d[y] |= 1;
        this.gather(all);
        // A selection goes with the rows a frame moved, and stays over rows written in place
        // (a whole frame of the same size is such); a new size ends it.
        if (resized) this.sel.clear();
        else this.sel.moved(cells);
        this.keyFrame = false;
        if (this.resting !== null && (all || this.restingTouched())) this.hoverResting();
        this.mirror?.mark(cells, all);
        this.blink();
    }

    // gather adds the notes of the cells' last update to those since the last draw: a row moved
    // from one that had moved is moved from where that one was drawn, and one moved from a row
    // built since is built.
    gather(all) {
        const c = this.cells, rows = c.rows;
        if (this.change.length !== rows) {
            this.change = new Uint8Array(rows);
            this.src = new Int16Array(rows);
            this.wasChange = new Uint8Array(rows);
            this.wasSrc = new Int16Array(rows);
            all = true;
        }
        const pc = this.change, ps = this.src;
        if (all) {
            pc.fill(1);
            return;
        }
        // Read through a copy: every move of the update reads the rows as they were before it.
        const was = this.wasChange, wasSrc = this.wasSrc;
        was.set(pc);
        wasSrc.set(ps);
        for (let y = 0; y < rows; y++) {
            const k = c.change[y];
            if (k === 1) pc[y] = 1;
            else if (k === 2) {
                const s = c.src[y];
                if (was[s] === 1) pc[y] = 1;
                else if (was[s] === 2) {
                    pc[y] = 2;
                    ps[y] = wasSrc[s];
                } else {
                    pc[y] = 2;
                    ps[y] = s;
                }
            }
        }
    }

    // restingTouched says whether the last update changed the line under the resting mouse, or
    // the link it was over.
    restingTouched() {
        const { cols, change } = this.cells;
        let [y0, y1] = lineAt(this.cells, this.cellAt(this.resting.x, this.resting.y).y);
        if (this.hover !== null) {
            y0 = Math.min(y0, Math.floor(this.hover.start / cols));
            y1 = Math.max(y1, Math.floor((this.hover.end - 1) / cols));
        }
        for (let y = y0; y <= y1; y++) if (change[y] !== 0) return true;
        return false;
    }

    // hoverResting shows the link now under the resting mouse.
    hoverResting() {
        const { x, y } = this.cellAt(this.resting.x, this.resting.y);
        this.setHover(linkAt(this.cells, x, y));
    }

    request() {
        if (this.scheduled || !this.visible || document.visibilityState === 'hidden' || this.backend === null) return;
        this.scheduled = true;
        requestAnimationFrame(this.frameCb);
    }

    // overlay works out what is drawn over the cells now, and marks the rows
    // where that differs from what was drawn.
    overlay() {
        const v = this.view, ov = this.ov, c = ov.cursor, cells = this.cells, th = cells.theme;
        const cf = v.cursor.flags;
        const show = (cf & CursorFlags.visible) !== 0 && (cf & CursorFlags.inView) !== 0 && v.rows > 0 && (this.blinkOn || !this.blinking());
        c.shape = -1;
        if (show) {
            let x = v.cursor.x, w = 1;
            if ((cf & CursorFlags.wideTail) !== 0 && x > 0) x--;
            if (cells.flags[v.cursor.y * cells.cols + x] & F.wide) w = 2;
            c.x = x;
            c.y = v.cursor.y;
            c.w = Math.min(w, cells.cols - x);
            // The library's shapes: 0 bar, 1 block, 2 underline, 3 hollow. Unfocused, a block is hollow.
            c.shape = v.cursor.shape === 1 && !this.focused ? 3 : v.cursor.shape;
        }
        const reverse = (v.modes & Modes.reverse) !== 0;
        ov.cursorColor = reverse ? th.bg : th.cursor;
        ov.cursorText = reverse ? th.fg : th.cursorAccent;
        this.sel.bounds(cells);
        const s0 = this.sel.s0, s1 = this.sel.s1;
        ov.sel0 = s0;
        ov.sel1 = s1;
        ov.selColor = th.selection;
        ov.selAlpha = th.selectionAlpha;
        ov.hover0 = this.hover ? this.hover.start : -1;
        ov.hover1 = this.hover ? this.hover.end : -1;
        const was = this.drawnOv, d = this.dirty, cols = cells.cols;
        const mark = markRows;
        const curY = c.shape >= 0 ? c.y : -1;
        if (curY !== was.curY || c.shape !== was.shape || c.x !== was.curX) {
            if (was.curY >= 0 && was.curY < d.length) d[was.curY] |= 2;
            if (curY >= 0) d[curY] |= 2;
        }
        if (s0 !== was.sel0 || s1 !== was.sel1) {
            mark(d, cols, was.sel0, was.sel1);
            mark(d, cols, s0, s1);
        }
        if (ov.hover0 !== was.hover0 || ov.hover1 !== was.hover1) {
            mark(d, cols, was.hover0, was.hover1);
            mark(d, cols, ov.hover0, ov.hover1);
        }
        was.curY = curY;
        was.curX = c.x;
        was.shape = c.shape;
        was.sel0 = s0;
        was.sel1 = s1;
        was.hover0 = ov.hover0;
        was.hover1 = ov.hover1;
    }

    frame() {
        this.scheduled = false;
        if (this.backend === null) return;
        clearTimeout(this.starve);
        this.starve = 0;
        if (this.view.seq === 0) return;
        // Gone out of sight between the frame's coming and its draw: read out of sight, as one
        // that came then is, or the machine sends nothing more until the terminal is shown.
        if (!this.visible || document.visibilityState === 'hidden') {
            if (this.acked !== this.view.seq) {
                this.sync();
                this.acked = this.view.seq;
                this.opts.onDrawn?.(this.view.seq, true);
            }
            return;
        }
        const t0 = performance.now();
        this.sync();
        this.overlay();
        let any = this.all;
        for (let y = 0; y < this.dirty.length && !any; y++) any = this.dirty[y] !== 0;
        if (!any) {
            // Nothing to draw (a new title, say): the frame is still shown.
            if (this.acked !== this.view.seq) {
                this.acked = this.view.seq;
                this.opts.onDrawn?.(this.view.seq);
            }
            return;
        }
        // The backends read the notes since their last draw.
        this.cells.change.set(this.change);
        this.cells.src.set(this.src);
        this.change.fill(0);
        let ok = this.backend.draw(this.cells, this.dirty, this.all, this.ov);
        if (!ok || this.backend.lost) {
            this.lose(this.backend.kind);
            this.overlay();
            ok = this.backend.draw(this.cells, this.dirty, true, this.ov);
        }
        this.dirty.fill(0);
        this.all = false;
        this.stats.draws++;
        this.opts.onPainted?.();
        const t1 = performance.now();
        this.stats.lastMs = t1 - t0;
        this.slowCheck(t1 - t0, t1);
        // A frame is acked once: a cursor's blink or a selection draws again, and the machine
        // counts an ack that names no frame on its way against the stream.
        if (ok && this.acked !== this.view.seq) {
            this.acked = this.view.seq;
            this.opts.onDrawn?.(this.view.seq);
        }
    }

    blinking() {
        return this.opts.blink && (this.view.cursor.flags & CursorFlags.blinking) !== 0;
    }

    // blink runs the cursor's blink only while it can be seen and has the focus.
    blink() {
        const want = this.blinking() && this.focused && this.visible && document.visibilityState === 'visible';
        if (want && this.blinkTimer === 0) {
            this.blinkTimer = setInterval(() => {
                this.blinkOn = !this.blinkOn;
                this.request();
            }, BLINK_MS);
        } else if (!want && this.blinkTimer !== 0) {
            clearInterval(this.blinkTimer);
            this.blinkTimer = 0;
            this.blinkOn = true;
            this.request();
        }
    }

    setFocused(on) {
        if (this.focused === on) return;
        this.focused = on;
        this.blinkOn = true;
        this.blink();
        this.request();
    }

    setTheme(theme) {
        this.opts.theme = theme;
        this.cells.setTheme(theme, this.colours);
        this.rebuild = true;
        this.request();
    }

    setFont(family, size) {
        if (family) this.opts.fontFamily = family;
        if (size) this.opts.fontSize = size;
        this.refit();
    }

    // fit is the columns and rows the element has room for at this font.
    fit(width = this.el.clientWidth, height = this.el.clientHeight) {
        const m = this.m0;
        return { cols: Math.max(1, Math.floor((width * m.scale) / m.cw)), rows: Math.max(1, Math.floor((height * m.scale) / m.ch)) };
    }

    // cellAt is the cell under a point of the page, kept to the grid.
    // laidOut: the point was moved to where it lies in the grid as laid out, before a scale
    // drew it smaller (term.js does so for mouse and wheel events): read against the box's own
    // size, not its drawn one.
    cellAt(clientX, clientY, laidOut = false) {
        const r = this.root.getBoundingClientRect();
        const cols = this.cells.cols, rows = this.cells.rows;
        const w = laidOut ? this.root.offsetWidth || r.width : r.width, h = laidOut ? this.root.offsetHeight || r.height : r.height;
        const x = Math.floor(((clientX - r.left) / w) * cols), y = Math.floor(((clientY - r.top) / h) * rows);
        return { x: Math.min(cols - 1, Math.max(0, x)), y: Math.min(rows - 1, Math.max(0, y)) };
    }

    // A program that reads the mouse has it; Shift takes it back for selecting.
    mouseTaken(e) {
        return (this.view.mouse & 7) !== 0 && !e.shiftKey && !(MAC && e.altKey);
    }

    // A link opens as xterm.js opens one: pressed and let go over the same link, whichever
    // button, the handler deciding by the keys held. Also over a program that reads the mouse
    // (term-rows.js calls these then, and says which presses the program is sent).
    linkPress(e) {
        this.linkDown = null;
        if (this.view.seq === 0 || e.pointerType === 'touch') return;
        const { x, y } = this.cellAt(e.clientX, e.clientY);
        this.linkDown = linkAt(this.cells, x, y);
    }

    linkRelease(e) {
        const d = this.linkDown;
        this.linkDown = null;
        if (d === null || d === undefined || this.view.seq === 0 || e.pointerType === 'touch') return;
        const { x, y } = this.cellAt(e.clientX, e.clientY);
        const l = linkAt(this.cells, x, y);
        if (l !== null && l.start === d.start && l.end === d.end && l.uri === d.uri) this.opts.links?.activate?.(e, l.uri);
    }

    // linkHover shows the link under the mouse; term-rows.js calls it over a program that
    // reads the mouse, as xterm.js shows its links there too.
    linkHover(e) {
        if (this.view.seq === 0 || e.pointerType === 'touch') return;
        this.resting = { x: e.clientX, y: e.clientY };
        if (!this.dragging) this.hoverResting();
    }

    down(e) {
        if (e.pointerType !== 'touch' && !this.mouseTaken(e)) this.linkPress(e);
        if (this.view.seq === 0 || e.button !== 0) return;
        const { x, y } = this.cellAt(e.clientX, e.clientY);
        if (e.pointerType === 'touch') {
            // A long press selects the word; a tap on a link offers it.
            this.cancelPress();
            this.press = { x, y, id: e.pointerId, t: setTimeout(() => {
                const [x0, x1] = wordAt(this.cells, x, y);
                this.sel.set(x0, y, x1, y);
                this.dragging = 'touch';
                this.press = null;
                this.request();
            }, PRESS_MS) };
            return;
        }
        if (this.mouseTaken(e)) return;
        this.root.setPointerCapture?.(e.pointerId);
        // Clicks counted here: a pointer event's detail is not the count in every browser.
        const t = performance.now(), last = this.lastClick;
        const n = last && t - last.t < CLICK_MS && last.x === x && last.y === y ? last.n + 1 : 1;
        this.lastClick = { t, x, y, n };
        if (n === 2) {
            const [x0, x1] = wordAt(this.cells, x, y);
            this.sel.set(x0, y, x1, y);
        } else if (n >= 3) {
            const [y0, y1] = lineAt(this.cells, y);
            this.sel.set(0, y0, this.cells.cols - 1, y1);
        } else if (e.shiftKey && !this.sel.empty) {
            this.sel.b = { x, y };
        } else {
            this.sel.clear();
            this.anchor = { x, y };
        }
        this.dragging = 'mouse';
        this.request();
    }

    move(e) {
        if (this.view.seq === 0) return;
        this.linkHover(e);
        const { x, y } = this.cellAt(e.clientX, e.clientY);
        if (this.press && e.pointerId === this.press.id && (x !== this.press.x || y !== this.press.y)) this.cancelPress();
        if (this.dragging) {
            if (this.anchor) {
                this.sel.set(this.anchor.x, this.anchor.y, x, y);
                this.anchor = null;
            } else if (!this.sel.empty) this.sel.b = { x, y };
            this.request();
        }
    }

    up(e) {
        this.linkRelease(e);
        if (this.press && e.pointerId === this.press.id) {
            // A tap: a link under it is offered.
            const { x, y } = this.press;
            this.cancelPress();
            const link = linkAt(this.cells, x, y);
            if (link) this.opts.links?.activate?.(e, link.uri);
        }
        // A selection the mouse made is told when the button is let go.
        if (this.dragging === 'mouse' && !this.sel.empty) this.opts.onSelect?.(this.getSelection());
        this.dragging = null;
        this.anchor = null;
        this.root.releasePointerCapture?.(e.pointerId);
    }

    cancelPress() {
        if (this.press) clearTimeout(this.press.t);
        this.press = null;
    }

    setHover(link) {
        const h = this.hover;
        if (link === null && h === null) return;
        if (link !== null && h !== null && link.start === h.start && link.end === h.end && link.uri === h.uri) return;
        this.hover = link;
        if (link) this.opts.links?.hover?.(link.uri);
        else this.opts.links?.leave?.();
        this.request();
    }

    hasSelection() {
        return !this.sel.empty;
    }

    // getSelection is the selected text, wrapped rows joined; '' for none.
    getSelection() {
        return this.sel.text(this.cells);
    }

    clearSelection() {
        if (this.sel.empty) return;
        this.sel.clear();
        this.request();
    }

    // select selects from one cell to another, both taken in.
    select(x0, y0, x1, y1) {
        if (this.view.seq === 0) return;
        this.sync();
        this.sel.set(x0, y0, x1, y1);
        this.request();
    }

    selectAll() {
        if (this.view.seq === 0) return;
        this.sel.set(0, 0, this.cells.cols - 1, this.cells.rows - 1);
        this.request();
    }

    // memory is about how many bytes this terminal holds beyond its script.
    memory() {
        const c = this.cells;
        return { cells: c.cols * c.rows * 22, surface: this.backend?.bytes() ?? 0 };
    }

    dispose() {
        this.ac.abort();
        this.io?.disconnect();
        clearInterval(this.blinkTimer);
        clearTimeout(this.parkTimer);
        clearTimeout(this.starve);
        this.cancelPress();
        this.mirror?.dispose();
        this.backend?.dispose();
        this.root.remove();
        this.backend = null;
    }
}
