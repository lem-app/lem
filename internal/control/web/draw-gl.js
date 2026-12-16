// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Drawing with WebGL 2: the cells go to a texture of one texel a cell (the
// rows a frame changed, nothing else), glyphs to an atlas, and one triangle
// over the canvas works out every pixel from the two: background, glyph,
// lines, cursor and selection, each pixel once, with no blending. A frame's
// work in script is packing its changed rows and a few calls, whatever
// changed; the rest is the GPU's, or the software GL's in the browser's GPU
// process when there is no GPU.

import { CLUSTER, F } from './draw-cells.js';
import { raster } from './draw-glyphs.js';

// Flags of a cell as the shader reads them.
const S_COLOR = 1, S_UL_SHIFT = 1, S_UL_MASK = 14, S_STRIKE = 16, S_OVER = 32, S_LINK = 64;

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
uniform sampler2D uAtlas;
uniform ivec2 uCell;      // a cell, in pixels
uniform int uHeight;      // the canvas, in pixels
uniform int uCols;
uniform int uSlots;       // atlas slots a row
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
  vec3 fg = rgb(d.g), bg = rgb(d.b), ul = rgb(d.a);
  int idx = cell.y * uCols + cell.x;
  bool cur = uCursor.z >= 0 && cell.y == uCursor.y && cell.x >= uCursor.x && cell.x < uCursor.x + uCursor.w;
  if (cur && uCursor.z == 1) { bg = uCursorColor; fg = uCursorText; }
  vec3 c = bg;
  if (slot != 0u) {
    ivec2 s = ivec2(int(slot % uint(uSlots)), int(slot / uint(uSlots))) * uCell;
    vec4 t = texelFetch(uAtlas, s + lp, 0);
    c = (f & ${S_COLOR}u) != 0u ? mix(c, t.rgb, t.a) : mix(c, fg, t.a);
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
    for (const n of ['uCells', 'uAtlas', 'uCell', 'uHeight', 'uCols', 'uSlots', 'uCursor', 'uCursorColor', 'uCursorText', 'uSel', 'uSelColor', 'uHover', 'uLine']) {
        u[n] = gl.getUniformLocation(p, n);
    }
    return { p, u };
}

const ATLAS_START = 512, ATLAS_MAX = 2048;

function glName(gl) {
    try {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
    } catch (e) {
        return '';
    }
}

export class GLBackend {
    // Throws when the browser gives no WebGL 2, or refuses it.
    constructor(canvas, { preserve = false, caveat = false } = {}) {
        this.kind = 'webgl';
        this.canvas = canvas;
        this.preserve = preserve;
        const gl = canvas.getContext('webgl2', {
            alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false,
            preserveDrawingBuffer: preserve, failIfMajorPerformanceCaveat: caveat,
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
        this.atlasTex = null;
        this.cols = 0;
        this.rows = 0;
        this.m = null;
        this.data = new Uint32Array(0);
        this.scratch = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        this.glyphs = 0; // rasterised since start
        this.atlasW = 0;
        this.atlasH = 0;
        this.epoch = -1;
        this.drawn = false;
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
            if (this.cellsTex) gl.deleteTexture(this.cellsTex);
            this.cellsTex = gl.createTexture();
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this.cellsTex);
            gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, cols, rows);
            for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
        }
        if (metricsChanged || this.atlasTex === null) this.resetAtlas(ATLAS_START);
        this.drawn = false;
    }

    resetAtlas(size) {
        const gl = this.gl, m = this.m;
        if (this.atlasTex === null || size !== this.atlasW) {
            if (this.atlasTex) gl.deleteTexture(this.atlasTex);
            this.atlasTex = gl.createTexture();
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
            gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, size, size);
            for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
            this.atlasW = this.atlasH = size;
        }
        this.slotsX = Math.max(2, Math.floor(this.atlasW / m.cw));
        this.slotsY = Math.max(1, Math.floor(this.atlasH / m.ch));
        this.next = 1; // slot 0: no glyph
        this.ascii = new Uint32Array(4 * 128); // slot + 1 << 16 when coloured; 0 not yet
        this.map = new Map();
        this.full = false;
        const sc = this.scratch.canvas;
        if (sc.width !== m.cw * 2 || sc.height !== m.ch) {
            sc.width = m.cw * 2;
            sc.height = m.ch;
        }
    }

    // slot is where a glyph is in the atlas, drawn there first if need be,
    // with 1 << 16 for a glyph of its own colours; 0 when the atlas is full.
    slot(cells, g, fl) {
        const custom = (fl & F.custom) !== 0;
        const style = custom ? 0 : ((fl & F.bold) !== 0 ? 1 : 0) | ((fl & F.italic) !== 0 ? 2 : 0);
        const wide = (fl & F.wide) !== 0;
        if (g < 128) {
            const v = this.ascii[style * 128 + g];
            if (v !== 0) return v;
        } else {
            const v = this.map.get((g * 4 + style) * 2 + (wide ? 1 : 0));
            if (v !== undefined) return v;
        }
        // A wide glyph takes two slots side by side in one row of the atlas.
        let s = this.next;
        if (wide && s % this.slotsX === this.slotsX - 1) s++;
        const end = s + (wide ? 2 : 1);
        if (end > this.slotsX * this.slotsY) {
            this.full = true;
            return 0;
        }
        this.next = end;
        const text = g >= CLUSTER ? cells.clusters[g - CLUSTER] : String.fromCodePoint(g);
        const { data, color } = raster(this.scratch, this.m, text, g >= CLUSTER ? 0 : g, style & 1, style & 2, wide);
        const gl = this.gl;
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
        gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, (s % this.slotsX) * this.m.cw, Math.floor(s / this.slotsX) * this.m.ch, gl.RGBA, gl.UNSIGNED_BYTE, data);
        this.glyphs++;
        const v = s | (color ? 1 << 16 : 0);
        if (g < 128) this.ascii[style * 128 + g] = v;
        else this.map.set((g * 4 + style) * 2 + (wide ? 1 : 0), v);
        return v;
    }

    packRow(cells, y) {
        const cols = this.cols, D = this.data;
        const G = cells.glyph, FL = cells.flags, FG = cells.fg, BG = cells.bg, UL = cells.ul;
        let i = y * cols, o = i * 4;
        for (let x = 0; x < cols; x++, i++, o += 4) {
            const f = FL[i];
            const g = G[i];
            let sv = 0;
            if (g !== 0 && (f & (F.invisible | F.tail)) === 0) sv = this.slot(cells, g, f);
            let sf = ((f & F.ulMask) >> F.ulShift) << S_UL_SHIFT;
            if (f & F.strike) sf |= S_STRIKE;
            if (f & F.over) sf |= S_OVER;
            if (f & F.link) sf |= S_LINK;
            if (sv & (1 << 16)) sf |= S_COLOR;
            D[o] = (sv & 0xffff) | (sf << 16);
            D[o + 1] = FG[i];
            D[o + 2] = BG[i];
            D[o + 3] = UL[i];
            // The second column of a wide glyph draws its right half.
            if ((f & F.wide) !== 0 && sv !== 0 && x + 1 < cols) {
                const t = FL[i + 1];
                let tf = sf & S_COLOR;
                tf |= ((t & F.ulMask) >> F.ulShift) << S_UL_SHIFT;
                if (t & F.strike) tf |= S_STRIKE;
                if (t & F.over) tf |= S_OVER;
                D[o + 4] = ((sv & 0xffff) + 1) | (tf << 16);
                D[o + 5] = FG[i + 1];
                D[o + 6] = BG[i + 1];
                D[o + 7] = UL[i + 1];
                x++;
                i++;
                o += 4;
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
            this.resetAtlas(this.atlasW);
            all = true;
        }
        let lo = this.rows, hi = -1;
        for (let pass = 0; pass < 2; pass++) {
            for (let y = 0; y < this.rows; y++) {
                if (!all && dirty[y] === 0) continue;
                this.packRow(cells, y);
                if (y < lo) lo = y;
                if (y > hi) hi = y;
            }
            if (!this.full) break;
            // The atlas filled: a larger one, or this one again, and every row anew.
            this.resetAtlas(Math.min(ATLAS_MAX, this.atlasW * 2));
            all = true;
        }
        this.full = false;
        if (!this.drawn) all = true;
        if (hi >= lo) {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this.cellsTex);
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, lo, this.cols, hi - lo + 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, this.data, lo * this.cols * 4);
        }
        const m = this.m, u = this.prog.u;
        const W = this.cols * m.cw, H = this.rows * m.ch;
        gl.viewport(0, 0, W, H);
        gl.useProgram(this.prog.p);
        gl.bindVertexArray(this.vao);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.cellsTex);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
        gl.uniform1i(u.uCells, 0);
        gl.uniform1i(u.uAtlas, 1);
        gl.uniform2i(u.uCell, m.cw, m.ch);
        gl.uniform1i(u.uHeight, H);
        gl.uniform1i(u.uCols, this.cols);
        gl.uniform1i(u.uSlots, this.slotsX);
        const c = ov.cursor;
        gl.uniform4i(u.uCursor, c.x, c.y, c.shape, c.w);
        gl.uniform3f(u.uCursorColor, ((ov.cursorColor >> 16) & 255) / 255, ((ov.cursorColor >> 8) & 255) / 255, (ov.cursorColor & 255) / 255);
        gl.uniform3f(u.uCursorText, ((ov.cursorText >> 16) & 255) / 255, ((ov.cursorText >> 8) & 255) / 255, (ov.cursorText & 255) / 255);
        gl.uniform2i(u.uSel, ov.sel0, ov.sel1);
        gl.uniform4f(u.uSelColor, ((ov.selColor >> 16) & 255) / 255, ((ov.selColor >> 8) & 255) / 255, (ov.selColor & 255) / 255, ov.selAlpha);
        gl.uniform2i(u.uHover, ov.hover0, ov.hover1);
        gl.uniform4i(u.uLine, m.ulTop, m.line, m.strikeTop, 0);
        if (this.preserve && !all) {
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
        this.drawn = true;
        return true;
    }

    // Bytes this holds on the GPU, about.
    bytes() {
        return this.atlasW * this.atlasH * 4 + this.cols * this.rows * 16 + this.canvas.width * this.canvas.height * 4 * (this.preserve ? 2 : 1);
    }

    dispose() {
        const gl = this.gl;
        try {
            gl.deleteTexture(this.cellsTex);
            gl.deleteTexture(this.atlasTex);
            gl.deleteProgram(this.prog.p);
            gl.deleteVertexArray(this.vao);
            // Now, not when collected: a page has few contexts.
            gl.getExtension('WEBGL_lose_context')?.loseContext();
        } catch (e) {
        }
    }
}
