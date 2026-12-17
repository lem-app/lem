// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Drawing with WebGL 2: the cells go to a texture of one texel a cell (the
// rows a frame changed, nothing else), glyphs to two atlases, and one
// triangle over the canvas works out every pixel from them: background,
// glyph, lines, cursor and selection, each pixel once, with no blending. A
// frame's work in script is packing its changed rows and a few calls,
// whatever changed; the rest is the GPU's, or the software GL's in the
// browser's GPU process when there is no GPU.
//
// The atlases start small and grow to a bound; past it the glyph used
// longest ago gives way. A screen with more different glyphs than the
// atlases hold is drawn right all the same, in passes: the first draws every
// cell with the glyphs that fit, and each after it draws only the cells left,
// with the atlases filled anew.

import { CLUSTER, F } from './draw-cells.js';
import { raster } from './draw-glyphs.js';

// Flags of a cell as the shader reads them.
const S_COLOR = 1, S_UL_SHIFT = 1, S_UL_MASK = 14, S_STRIKE = 16, S_OVER = 32, S_LINK = 64, S_SKIP = 128;

const VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D uCells;
uniform sampler2D uAtlas;     // glyphs of one colour: their coverage, in red
uniform sampler2D uColour;    // glyphs of their own colours
uniform ivec2 uCell;      // a cell, in pixels
uniform int uHeight;      // the canvas, in pixels
uniform int uCols;
uniform int uSlots;       // slots a row: the atlas of one colour
uniform int uSlotsC;      // and the atlas of colours
uniform ivec4 uCursor;    // column, row, shape (0 bar, 1 block, 2 underline, 3 hollow; -1 none), cells wide
uniform vec3 uCursorColor;
uniform vec3 uCursorText;
uniform ivec2 uSel;       // first and past last cell selected, as y * cols + x
uniform vec4 uSelColor;
uniform ivec2 uHover;     // the link under the pointer, the same way
uniform ivec4 uLine;      // underline top, line thickness, strike top, unused
out vec4 o;
vec3 rgb(uint c) { return vec3(float((c >> 16) & 255u), float((c >> 8) & 255u), float(c & 255u)) / 255.0; }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  p.y = uHeight - 1 - p.y;
  ivec2 cell = p / uCell;
  ivec2 lp = p - cell * uCell;
  uvec4 d = texelFetch(uCells, cell, 0);
  uint slot = d.r & 65535u;
  uint f = d.r >> 16;
  // A cell another pass draws: what is under it stays.
  if ((f & ${S_SKIP}u) != 0u) discard;
  vec3 fg = rgb(d.g), bg = rgb(d.b), ul = rgb(d.a);
  int idx = cell.y * uCols + cell.x;
  bool cur = uCursor.z >= 0 && cell.y == uCursor.y && cell.x >= uCursor.x && cell.x < uCursor.x + uCursor.w;
  if (cur && uCursor.z == 1) { bg = uCursorColor; fg = uCursorText; }
  vec3 c = bg;
  if (slot != 0u) {
    bool own = (f & ${S_COLOR}u) != 0u;
    uint sx = uint(own ? uSlotsC : uSlots);
    ivec2 s = ivec2(int(slot % sx), int(slot / sx)) * uCell;
    if (own) {
      vec4 t = texelFetch(uColour, s + lp, 0);
      c = mix(c, t.rgb, t.a);
    } else {
      c = mix(c, fg, texelFetch(uAtlas, s + lp, 0).r);
    }
  }
  // Most pixels have no line, cursor, selection or link over them: one test
  // for all of those, and the rest only when it passes.
  int idxEnd = idx + 1;
  bool over = (f & ${S_UL_MASK | S_STRIKE | S_OVER | S_LINK}u) != 0u || cell.y == uCursor.y ||
    (idxEnd > uSel.x && idx < uSel.y) || (idxEnd > uHover.x && idx < uHover.y);
  if (over) {
    int t = uLine.y, y = lp.y, uy = uLine.x;
    uint u = (f >> ${S_UL_SHIFT}u) & 7u;
    if (u == 0u && (f & ${S_LINK}u) != 0u) u = 4u; // a program's link: dotted, until the pointer is on it
    int ax = p.x;
    bool line = false;
    if (u == 1u) line = y >= uy && y < uy + t;
    else if (u == 2u) line = (y >= uy - t && y < uy) || (y >= uy + t && y < uy + 2 * t);
    else if (u == 3u) {
      float w = float(uy) + float(t) * (0.5 + 0.9 * sin(6.2831853 * float(ax) / float(uCell.x)));
      line = abs(float(y) + 0.5 - w) < float(t) * 0.75;
    }
    else if (u == 4u) line = y >= uy && y < uy + t && ((ax / t) & 1) == 0;
    else if (u == 5u) line = y >= uy && y < uy + t && (ax % (6 * t)) < 4 * t;
    if (line) c = ul;
    if ((f & ${S_STRIKE}u) != 0u && y >= uLine.z && y < uLine.z + t) c = fg;
    if ((f & ${S_OVER}u) != 0u && y < t) c = fg;
    if (idx >= uHover.x && idx < uHover.y && y >= uy && y < uy + t) c = fg;
    if (cur) {
      int cw = uCell.x * uCursor.w, lx = p.x - uCursor.x * uCell.x;
      int ct = max(t, uCell.x / 8);
      if ((uCursor.z == 0 && lx < ct) || (uCursor.z == 2 && y >= uCell.y - ct) ||
          (uCursor.z == 3 && (lx < t || lx >= cw - t || y < t || y >= uCell.y - t))) c = uCursorColor;
    }
    if (idx >= uSel.x && idx < uSel.y) c = mix(c, uSelColor.rgb, uSelColor.a);
}
  o = vec4(c, 1.0);
}`;

function program(gl) {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]]) {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`draw-gl: ${gl.getShaderInfoLog(s)}`);
        gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`draw-gl: ${gl.getProgramInfoLog(p)}`);
    const u = {};
    for (const n of ['uCells', 'uAtlas', 'uColour', 'uCell', 'uHeight', 'uCols', 'uSlots', 'uSlotsC', 'uCursor', 'uCursorColor', 'uCursorText', 'uSel', 'uSelColor', 'uHover', 'uLine']) {
        u[n] = gl.getUniformLocation(p, n);
    }
    return { p, u };
}

// The atlases: as wide as a GPU is sure to take, a few rows of cells to start with, twice as
// many rows when full, up to ATLAS_MAX high; past that the glyph seen longest ago gives way.
// Glyphs of one colour (most) keep their coverage alone, a byte a pixel; emoji keep theirs.
const ATLAS_W = 2048, ATLAS_MAX = 2048, COLOUR_MAX = 1024, START_ROWS = 4;
// A slot's number fits the 16 bits a cell gives it.
const SLOTS_MAX = 65535;
const FREE = -1, TAIL = -2;

// An Atlas is one texture of glyphs in slots of a cell, a wide glyph in two side by side, at
// an even slot. Every slot has the draw it was last used in, and the glyph seen longest ago
// gives way to a new one, never one the draw under way uses.
class Atlas {
    constructor(gl, unit, colour, m, onEvict) {
        this.gl = gl;
        this.unit = unit;
        this.colour = colour;
        this.cw = m.cw;
        this.ch = m.ch;
        this.onEvict = onEvict;
        const side = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE) || ATLAS_W, ATLAS_W);
        this.slotsX = Math.max(2, Math.floor(Math.min(side, colour ? COLOUR_MAX : ATLAS_W) / m.cw) & ~1);
        this.maxRows = Math.max(1, Math.min(Math.floor(Math.min(side, colour ? COLOUR_MAX : ATLAS_MAX) / m.ch), Math.floor(SLOTS_MAX / this.slotsX)));
        this.rows = Math.min(this.maxRows, colour ? 1 : START_ROWS);
        const cap = this.slotsX * this.maxRows;
        this.owner = new Int32Array(cap).fill(FREE);
        this.stamp = new Uint32Array(cap);
        this.loose = []; // single free slots, the halves of a wide glyph that gave way
        this.order = null; // the slots that may give way in this draw, oldest first
        this.orderAt = 0;
        this.orderFor = -1;
        this.tex = this.make(this.rows);
        this.next = 1; // slot 0: no glyph
    }

    get width() {
        return this.slotsX * this.cw;
    }

    make(rows) {
        const gl = this.gl;
        const t = gl.createTexture();
        gl.activeTexture(this.unit);
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texStorage2D(gl.TEXTURE_2D, 1, this.colour ? gl.RGBA8 : gl.R8, this.width, rows * this.ch);
        for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
        return t;
    }

    // grow doubles the rows, the glyphs copied over; false when it cannot.
    grow() {
        if (this.rows >= this.maxRows) return false;
        const gl = this.gl;
        const rows = Math.min(this.maxRows, this.rows * 2);
        const old = this.tex;
        const t = this.make(rows);
        const fb = gl.createFramebuffer();
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, old, 0);
        if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
            gl.activeTexture(this.unit);
            gl.bindTexture(gl.TEXTURE_2D, t);
            gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, this.width, this.rows * this.ch);
        } else {
            // Not to be read back here: the glyphs are drawn again as they come.
            this.clear();
        }
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        gl.deleteFramebuffer(fb);
        gl.deleteTexture(old);
        this.tex = t;
        this.rows = rows;
        return true;
    }

    // alloc is a slot for a glyph, one wide or not, that may take one used before draw now; -1
    // when every slot is used by this draw.
    alloc(wide, now) {
        const cap = this.slotsX * this.rows;
        if (!wide && this.loose.length > 0) return this.loose.pop();
        let s = this.next;
        if (wide && (s & 1) !== 0) {
            if (s < cap) this.loose.push(s);
            s++;
        }
        if (s + (wide ? 2 : 1) <= cap) {
            this.next = s + (wide ? 2 : 1);
            return s;
        }
        if (this.grow()) return this.alloc(wide, now);
        return this.evict(wide, now);
    }

    evict(wide, now) {
        if (this.orderFor !== now) {
            // Once a draw: the slots of glyphs not used in it, those seen longest ago first.
            const heads = [];
            for (let s = 1; s < this.next; s++) if (this.owner[s] >= 0 && this.stamp[s] < now) heads.push(s);
            heads.sort((a, b) => this.stamp[a] - this.stamp[b]);
            this.order = heads;
            this.orderAt = 0;
            this.orderFor = now;
        }
        // A slot is to be had if it is free or its glyph was not used in this draw.
        const ok = (s) => this.owner[s] === FREE || this.stamp[s] < now;
        while (this.orderAt < this.order.length) {
            const s = this.order[this.orderAt++];
            if (this.owner[s] < 0 || this.stamp[s] >= now) continue;
            if (!wide) {
                const was = this.owner[s + 1] === TAIL;
                this.free(s);
                // The other half of a wide glyph that gave way is free for the next.
                if (was) this.loose.push(s + 1);
                return s;
            }
            // A wide glyph takes an even slot and the one after it.
            const a = s & ~1;
            if (a === 0 || !ok(a) || !ok(a + 1)) continue;
            this.free(a);
            this.free(a + 1);
            this.loose = this.loose.filter((x) => x !== a && x !== a + 1);
            return a;
        }
        return -1;
    }

    free(s) {
        const k = this.owner[s];
        if (k === FREE) return;
        if (k === TAIL) {
            // The second half of a wide glyph: the glyph goes, from its first.
            this.owner[s] = FREE;
            this.free(s - 1);
            return;
        }
        this.owner[s] = FREE;
        if (this.owner[s + 1] === TAIL) this.owner[s + 1] = FREE;
        this.onEvict(k);
    }

    set(key, s, wide, now) {
        this.owner[s] = key;
        this.stamp[s] = now;
        if (wide) {
            this.owner[s + 1] = TAIL;
            this.stamp[s + 1] = now;
        }
    }

    // upload takes a glyph from the top left w by h of a canvas. White on clear, premultiplied,
    // its red is its coverage: the atlas of one colour keeps that. One of its own colours keeps
    // them, not premultiplied, as the shader mixes them.
    upload(s, w, h, canvas) {
        const gl = this.gl;
        gl.activeTexture(this.unit);
        gl.bindTexture(gl.TEXTURE_2D, this.tex);
        gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !this.colour);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, (s % this.slotsX) * this.cw, Math.floor(s / this.slotsX) * this.ch, w, h,
            this.colour ? gl.RGBA : gl.RED, gl.UNSIGNED_BYTE, canvas);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    }

    // clear forgets every glyph; the texture stays, to be drawn over.
    clear() {
        for (let s = 1; s < this.next; s++) {
            const k = this.owner[s];
            if (k >= 0) this.onEvict(k);
        }
        this.owner.fill(FREE);
        this.loose = [];
        this.next = 1;
        this.orderFor = -1;
    }

    bytes() {
        return this.width * this.rows * this.ch * (this.colour ? 4 : 1);
    }

    dispose() {
        this.gl.deleteTexture(this.tex);
    }
}

function glName(gl) {
    try {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
    } catch (e) {
        return '';
    }
}

// Glyph keys below this are looked up in a table, not a map: ASCII in its four styles, narrow.
const FAST = 4 * 128 * 2;
// What a glyph is waiting for when the atlases have no room in this draw.
const PENDING = -1;
// Flags that keep a cell off the plain ASCII path: another style, wide, a shape, hidden, a tail.
const PLAIN_NOT = F.custom | F.bold | F.italic | F.wide | F.invisible | F.tail;

export class GLBackend {
    // Throws when the browser gives no WebGL 2, or refuses it.
    // desynchronized asks for a canvas shown as soon as drawn, past the page's compositing: a
    // frame sooner where the browser gives it, torn where it does; off unless asked, to measure.
    constructor(canvas, { preserve = false, caveat = false, desynchronized = false } = {}) {
        this.kind = 'webgl';
        this.canvas = canvas;
        this.preserve = preserve;
        const gl = canvas.getContext('webgl2', {
            alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false,
            preserveDrawingBuffer: preserve, failIfMajorPerformanceCaveat: caveat, desynchronized,
        });
        if (!gl) throw new Error('draw-gl: no WebGL 2');
        // Asked to refuse a slow GL, refuse one that names itself software,
        // as a browser started to allow it may not.
        if (caveat && /swiftshader|llvmpipe|softpipe|software|basic render/i.test(glName(gl))) {
            gl.getExtension('WEBGL_lose_context')?.loseContext();
            throw new Error('draw-gl: a software GL');
        }
        this.gl = gl;
        this.prog = program(gl);
        this.vao = gl.createVertexArray();
        this.cellsTex = null;
        this.mono = null;
        this.colour = null;
        this.cols = 0;
        this.rows = 0;
        this.m = null;
        this.data = new Uint32Array(0);
        this.passData = null;
        this.scratch = document.createElement('canvas').getContext('2d');
        this.glyphs = 0; // rasterised since start
        this.passes = 0; // draws that took more than one pass, since start
        this.epoch = -1;
        this.drawn = false;
        this.now = 0; // draws since start: a glyph's last use
        this.fast = new Int32Array(FAST);
        this.where = new Map();
        this.pend = [];
        this.forget = (key) => {
            if (key < FAST) this.fast[key] = 0;
            else this.where.delete(key);
        };
    }

    get lost() {
        return this.gl.isContextLost();
    }

    // layout is called when the grid or the cell changes.
    layout(cols, rows, m) {
        const gl = this.gl;
        const metricsChanged = this.m === null || m.cw !== this.m.cw || m.ch !== this.m.ch || m.px !== this.m.px || m.family !== this.m.family;
        this.m = m;
        if (cols !== this.cols || rows !== this.rows || this.cellsTex === null) {
            this.cols = cols;
            this.rows = rows;
            this.data = new Uint32Array(cols * rows * 4);
            this.passData = null;
            if (this.cellsTex) gl.deleteTexture(this.cellsTex);
            this.cellsTex = gl.createTexture();
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this.cellsTex);
            gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, cols, rows);
            for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
        }
        if (metricsChanged || this.mono === null) this.atlases();
        this.drawn = false;
    }

    // atlases makes both atlases anew, for the cell of now, every glyph to be drawn again.
    atlases() {
        const gl = this.gl, m = this.m;
        this.mono?.dispose();
        this.colour?.dispose();
        this.fast.fill(0);
        this.where.clear();
        this.mono = new Atlas(gl, gl.TEXTURE1, false, m, this.forget);
        this.colour = new Atlas(gl, gl.TEXTURE2, true, m, this.forget);
        const sc = this.scratch.canvas;
        if (sc.width !== m.cw * 2 || sc.height !== m.ch) {
            sc.width = m.cw * 2;
            sc.height = m.ch;
        }
    }

    // slot is where a glyph is, drawn into an atlas first if need be, with 1 << 16 for a glyph
    // of its own colours; PENDING when neither atlas has room in this draw.
    slot(cells, g, fl) {
        const custom = (fl & F.custom) !== 0;
        const style = custom ? 0 : ((fl & F.bold) !== 0 ? 1 : 0) | ((fl & F.italic) !== 0 ? 2 : 0);
        const wide = (fl & F.wide) !== 0;
        const key = (g * 4 + style) * 2 + (wide ? 1 : 0);
        let v = key < FAST ? this.fast[key] - 1 : (this.where.get(key) ?? -1);
        if (v >= 0) {
            const a = v >> 16 ? this.colour : this.mono, s = v & 0xffff;
            a.stamp[s] = this.now;
            if (wide) a.stamp[s + 1] = this.now;
            return v;
        }
        const text = g >= CLUSTER ? cells.clusters[g - CLUSTER] : String.fromCodePoint(g);
        const { w, h, color } = raster(this.scratch, this.m, text, g >= CLUSTER ? 0 : g, style & 1, style & 2, wide);
        const a = color ? this.colour : this.mono;
        const s = a.alloc(wide, this.now);
        if (s < 0) return PENDING;
        a.upload(s, w, h, this.scratch.canvas);
        a.set(key, s, wide, this.now);
        this.glyphs++;
        v = s | (color ? 1 << 16 : 0);
        if (key < FAST) this.fast[key] = v + 1;
        else this.where.set(key, v);
        return v;
    }

    // packCell writes cell i into out at word o, with glyph slot sv; a wide glyph's second
    // column too, at o + 4. Says how many cells it wrote.
    packCell(cells, i, sv, out, o, x) {
        const FL = cells.flags, f = FL[i];
        let sf = ((f & F.ulMask) >> F.ulShift) << S_UL_SHIFT;
        if (f & F.strike) sf |= S_STRIKE;
        if (f & F.over) sf |= S_OVER;
        if (f & F.link) sf |= S_LINK;
        if (sv > 0 && sv & (1 << 16)) sf |= S_COLOR;
        out[o] = (sv > 0 ? sv & 0xffff : 0) | (sf << 16);
        out[o + 1] = cells.fg[i];
        out[o + 2] = cells.bg[i];
        out[o + 3] = cells.ul[i];
        // The second column of a wide glyph draws its right half.
        if ((f & F.wide) !== 0 && sv > 0 && x + 1 < this.cols) {
            const t = FL[i + 1];
            let tf = sf & S_COLOR;
            tf |= ((t & F.ulMask) >> F.ulShift) << S_UL_SHIFT;
            if (t & F.strike) tf |= S_STRIKE;
            if (t & F.over) tf |= S_OVER;
            out[o + 4] = ((sv & 0xffff) + 1) | (tf << 16);
            out[o + 5] = cells.fg[i + 1];
            out[o + 6] = cells.bg[i + 1];
            out[o + 7] = cells.ul[i + 1];
            return 2;
        }
        return 1;
    }

    packRow(cells, y) {
        const cols = this.cols, D = this.data;
        const G = cells.glyph, FL = cells.flags;
        let i = y * cols, o = i * 4;
        for (let x = 0; x < cols;) {
            const f = FL[i];
            const g = G[i];
            let sv = 0;
            if (g < 128 && g !== 0 && (f & PLAIN_NOT) === 0 && this.fast[g * 8] !== 0) {
                // Most cells: a plain ASCII glyph the atlas has, looked up and marked here.
                sv = this.fast[g * 8] - 1;
                this.mono.stamp[sv & 0xffff] = this.now;
            } else if (g !== 0 && (f & (F.invisible | F.tail)) === 0) {
                sv = this.slot(cells, g, f);
                // Drawn in a pass of its own, after this one.
                if (sv === PENDING) this.pend.push(i, x);
            }
            const n = this.packCell(cells, i, sv, D, o, x);
            x += n;
            i += n;
            o += 4 * n;
        }
    }

    // mark notes, for every glyph a row not packed again shows, that this draw uses it: the
    // whole canvas is drawn, and those glyphs must stay.
    mark(dirty, all) {
        if (all || this.preserve) return;
        const D = this.data, cols = this.cols, now = this.now;
        for (let y = 0; y < this.rows; y++) {
            if (dirty[y] !== 0) continue;
            for (let o = y * cols * 4, e = o + cols * 4; o < e; o += 4) {
                const s = D[o] & 0xffff;
                if (s !== 0) ((D[o] >> 16) & S_COLOR ? this.colour : this.mono).stamp[s] = now;
            }
        }
    }

    // draw packs the rows marked in dirty (all of them when all) and draws.
    // ov is what is drawn over the cells: cursor, selection, link.
    draw(cells, dirty, all, ov) {
        const gl = this.gl;
        if (gl.isContextLost()) return false;
        if (cells.epoch !== this.epoch) {
            // The cells' clusters were numbered again: glyphs by number are stale.
            this.epoch = cells.epoch;
            this.mono.clear();
            this.colour.clear();
            all = true;
        }
        if (this.again) {
            // The last draw took passes: what it left in the atlases is not what the cells say.
            this.again = false;
            all = true;
        }
        if (!this.drawn) all = true;
        this.now++;
        this.pend.length = 0;
        this.mark(dirty, all);
        let lo = this.rows, hi = -1;
        for (let y = 0; y < this.rows; y++) {
            if (!all && dirty[y] === 0) continue;
            this.packRow(cells, y);
            if (y < lo) lo = y;
            if (y > hi) hi = y;
        }
        if (hi >= lo) this.cellsUp(this.data, lo, hi);
        this.uniforms(ov);
        this.pass(dirty, all);
        // Glyphs that found no room: drawn over the first pass in passes of their own, the
        // atlases cleared for each, every other cell left as the pass before drew it.
        while (this.pend.length > 0) {
            this.passes++;
            this.again = true;
            this.mono.clear();
            this.colour.clear();
            this.now++;
            const P = (this.passData ??= new Uint32Array(this.data.length));
            for (let o = 0; o < P.length; o += 4) P[o] = S_SKIP << 16;
            const left = [];
            let plo = this.rows, phi = -1;
            for (let k = 0; k < this.pend.length; k += 2) {
                const i = this.pend[k], x = this.pend[k + 1];
                const sv = this.slot(cells, cells.glyph[i], cells.flags[i]);
                if (sv === PENDING) {
                    left.push(i, x);
                    continue;
                }
                this.packCell(cells, i, sv, P, i * 4, x);
                const y = Math.floor(i / this.cols);
                if (y < plo) plo = y;
                if (y > phi) phi = y;
            }
            // A glyph larger than an atlas empty: there is nothing more to do for it.
            if (left.length === this.pend.length) break;
            this.pend = left;
            // Only the rows written: the others of the texture still hold the first pass's cells.
            this.cellsUp(P, plo, phi);
            this.pass(dirty, true, plo, phi);
        }
        this.drawn = true;
        return true;
    }

    cellsUp(D, lo, hi) {
        const gl = this.gl;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.cellsTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, lo, this.cols, hi - lo + 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, D, lo * this.cols * 4);
    }

    uniforms(ov) {
        const gl = this.gl, m = this.m, u = this.prog.u;
        const H = this.rows * m.ch;
        gl.viewport(0, 0, this.cols * m.cw, H);
        gl.useProgram(this.prog.p);
        gl.bindVertexArray(this.vao);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.cellsTex);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.mono.tex);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.colour.tex);
        gl.uniform1i(u.uCells, 0);
        gl.uniform1i(u.uAtlas, 1);
        gl.uniform1i(u.uColour, 2);
        gl.uniform2i(u.uCell, m.cw, m.ch);
        gl.uniform1i(u.uHeight, H);
        gl.uniform1i(u.uCols, this.cols);
        gl.uniform1i(u.uSlots, this.mono.slotsX);
        gl.uniform1i(u.uSlotsC, this.colour.slotsX);
        const c = ov.cursor;
        gl.uniform4i(u.uCursor, c.x, c.y, c.shape, c.w);
        gl.uniform3f(u.uCursorColor, ((ov.cursorColor >> 16) & 255) / 255, ((ov.cursorColor >> 8) & 255) / 255, (ov.cursorColor & 255) / 255);
        gl.uniform3f(u.uCursorText, ((ov.cursorText >> 16) & 255) / 255, ((ov.cursorText >> 8) & 255) / 255, (ov.cursorText & 255) / 255);
        gl.uniform2i(u.uSel, ov.sel0, ov.sel1);
        gl.uniform4f(u.uSelColor, ((ov.selColor >> 16) & 255) / 255, ((ov.selColor >> 8) & 255) / 255, (ov.selColor & 255) / 255, ov.selAlpha);
        gl.uniform2i(u.uHover, ov.hover0, ov.hover1);
        gl.uniform4i(u.uLine, m.ulTop, m.line, m.strikeTop, 0);
    }

    // pass draws the cells as packed, every row, or with the canvas kept the rows in dirty; or
    // rows lo to hi alone.
    pass(dirty, all, lo = -1, hi = -1) {
        const gl = this.gl, m = this.m, W = this.cols * m.cw, H = this.rows * m.ch;
        // The atlases may have been made anew by a glyph that came in this pass.
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.mono.tex);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.colour.tex);
        if (lo >= 0) {
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(0, H - (hi + 1) * m.ch, W, (hi - lo + 1) * m.ch);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            gl.disable(gl.SCISSOR_TEST);
        } else if (this.preserve && !all) {
            // Only the rows that changed: the rest of the canvas is kept.
            gl.enable(gl.SCISSOR_TEST);
            let y = 0;
            while (y < this.rows) {
                if (dirty[y] === 0) {
                    y++;
                    continue;
                }
                let e = y;
                while (e + 1 < this.rows && dirty[e + 1] !== 0) e++;
                gl.scissor(0, H - (e + 1) * m.ch, W, (e - y + 1) * m.ch);
                gl.drawArrays(gl.TRIANGLES, 0, 3);
                y = e + 1;
            }
            gl.disable(gl.SCISSOR_TEST);
        } else {
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
    }

    // Bytes this holds on the GPU, about.
    bytes() {
        return (this.mono?.bytes() ?? 0) + (this.colour?.bytes() ?? 0) + this.cols * this.rows * 16 + this.canvas.width * this.canvas.height * 4 * (this.preserve ? 2 : 1);
    }

    dispose() {
        const gl = this.gl;
        try {
            gl.deleteTexture(this.cellsTex);
            this.mono?.dispose();
            this.colour?.dispose();
            gl.deleteProgram(this.prog.p);
            gl.deleteVertexArray(this.vao);
            // Now, not when collected: a page has few contexts, and Safari kills a page whose
            // canvases pass its bound of memory.
            gl.getExtension('WEBGL_lose_context')?.loseContext();
        } catch (e) {
        }
        this.canvas.width = this.canvas.height = 0;
        this.scratch.canvas.width = this.scratch.canvas.height = 0;
        this.mono = this.colour = null;
        this.data = new Uint32Array(0);
        this.passData = null;
    }
}
