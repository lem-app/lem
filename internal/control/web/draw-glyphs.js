// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Cell metrics, the characters drawn from shapes rather than from the font,
// and the glyph atlas the WebGL renderer samples.

// measure is the cell of a font in device pixels: whole pixels, so that
// every row and column starts on a pixel and backgrounds meet without seams.
// One context to measure with, of one pixel: a canvas made at each measure would hold its
// pixels until collected.
let measurer = null;
export function measure(family, size, scale) {
    if (measurer === null) {
        const cv = document.createElement('canvas');
        cv.width = cv.height = 1;
        measurer = cv.getContext('2d');
    }
    const c = measurer;
    const px = size * scale;
    c.font = `${px}px ${family}`;
    const m = c.measureText('M');
    const asc = m.fontBoundingBoxAscent ?? m.actualBoundingBoxAscent ?? px * 0.8;
    const desc = m.fontBoundingBoxDescent ?? m.actualBoundingBoxDescent ?? px * 0.2;
    const cw = Math.max(1, Math.round(m.width));
    const ch = Math.max(1, Math.ceil(asc + desc));
    const baseline = Math.round(asc + (ch - asc - desc) / 2);
    // Lines: one thickness for underline, strike, overline and the cursor's.
    const line = Math.max(1, Math.round(ch / 17));
    const ulTop = Math.min(ch - 2 * line, baseline + line);
    const strikeTop = Math.max(0, Math.round(baseline - px * 0.3) - Math.floor(line / 2));
    return { cw, ch, advance: m.width, px, baseline, family, scale, line, ulTop, strikeTop };
}

export const fontOf = (m, bold, italic) => `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${m.px}px ${m.family}`;

// Box drawing: the weight of each arm (up, right, down, left) of U+2500 to
// U+257F: 0 none, 1 light, 2 heavy, 3 double; '-' a character drawn
// otherwise (dashes, arcs, diagonals).
const ARMS = (
    '0101 0202 1010 2020 - - - - - - - - 0110 0210 0120 0220 0011 0012 0021 0022 1100 1200 2100 2200 1001 1002 2001 2002 ' +
    '1110 1210 2110 1120 2120 2210 1220 2220 1011 1012 2011 1021 2021 2012 1022 2022 0111 0112 0211 0212 0121 0122 0221 0222 ' +
    '1101 1102 1201 1202 2101 2102 2201 2202 1111 1112 1211 1212 2111 1121 2121 2112 2211 1122 1221 2212 1222 2122 2221 2222 ' +
    '- - - - 0303 3030 0310 0130 0330 0013 0031 0033 1300 3100 3300 1003 3001 3003 1310 3130 3330 1013 3031 3033 0313 0131 0333 ' +
    '1303 3101 3303 1313 3131 3333 - - - - - - - 0001 1000 0100 0010 0002 2000 0200 0020 0201 1020 0102 2010'
).split(' ');

// Dashed lines: U+2504 to U+250B and U+254C to U+254F, as [dashes, heavy, vertical].
const DASHES = {
    0x2504: [3, 0, 0], 0x2505: [3, 1, 0], 0x2506: [3, 0, 1], 0x2507: [3, 1, 1],
    0x2508: [4, 0, 0], 0x2509: [4, 1, 0], 0x250a: [4, 0, 1], 0x250b: [4, 1, 1],
    0x254c: [2, 0, 0], 0x254d: [2, 1, 0], 0x254e: [2, 0, 1], 0x254f: [2, 1, 1],
};

// Quadrants of U+2596 to U+259F, as bits: 1 upper left, 2 upper right, 4 lower left, 8 lower right.
const QUADS = [4, 8, 1, 13, 9, 7, 11, 2, 6, 14];

// shape draws the character c into the w by h box at x, y with the
// context's fill style, and says whether it knew it.
export function shape(ctx, c, x, y, w, h) {
    const t = Math.max(1, Math.round(h / 17)); // a light line
    if (c >= 0x2500 && c <= 0x257f) return box(ctx, c, x, y, w, h, t);
    if (c >= 0x2580 && c <= 0x259f) return block(ctx, c, x, y, w, h);
    if (c >= 0x2800 && c <= 0x28ff) return braille(ctx, c - 0x2800, x, y, w, h);
    if (c >= 0xe0b0 && c <= 0xe0bf) return powerline(ctx, c, x, y, w, h, t);
    if (c === 0xe0d2 || c === 0xe0d4) return trapezoid(ctx, c, x, y, w, h);
    if (c >= 0x1fb00 && c <= 0x1fb3b) return sextant(ctx, c - 0x1fb00, x, y, w, h);
    return false;
}

// Sextants, U+1FB00 to U+1FB3B: a cell in two columns of three, each part of the 64 there but
// none, all, and the left or the right column (which have characters of their own): bits from
// the top left, across then down.
function sextant(ctx, i, x, y, w, h) {
    let n = i + 1;
    if (n >= 21) n++;
    if (n >= 42) n++;
    const xs = [x, x + Math.round(w / 2), x + w], ys = [y, y + Math.round(h / 3), y + Math.round((2 * h) / 3), y + h];
    for (let k = 0; k < 6; k++) {
        if (!(n & (1 << k))) continue;
        const cx = k & 1, cy = k >> 1;
        ctx.fillRect(xs[cx], ys[cy], xs[cx + 1] - xs[cx], ys[cy + 1] - ys[cy]);
    }
    return true;
}

// The powerline extra's trapezoids: U+E0D2 its left half, U+E0D4 its right, filled.
function trapezoid(ctx, c, x, y, w, h) {
    ctx.beginPath();
    if (c === 0xe0d2) {
        ctx.moveTo(x, y);
        ctx.lineTo(x + w, y);
        ctx.lineTo(x + w / 2, y + h);
        ctx.lineTo(x, y + h);
    } else {
        ctx.moveTo(x, y);
        ctx.lineTo(x + w, y);
        ctx.lineTo(x + w, y + h);
        ctx.lineTo(x + w / 2, y + h);
    }
    ctx.closePath();
    ctx.fill();
    return true;
}

function box(ctx, c, x, y, w, h, t) {
    const arms = ARMS[c - 0x2500];
    if (arms === '-' || arms === undefined) {
        const d = DASHES[c];
        if (d) {
            const [n, heavy, vert] = d;
            const k = heavy ? t * 2 : t;
            const len = vert ? h : w;
            for (let i = 0; i < n; i++) {
                const a = Math.round((i * len) / n), b = Math.round(((i + 0.6) * len) / n);
                if (vert) ctx.fillRect(x + Math.floor((w - k) / 2), y + a, k, Math.max(1, b - a));
                else ctx.fillRect(x + a, y + Math.floor((h - k) / 2), Math.max(1, b - a), k);
            }
            return true;
        }
        if (c >= 0x256d && c <= 0x2570) return arc(ctx, c, x, y, w, h, t);
        if (c >= 0x2571 && c <= 0x2573) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(x, y, w, h);
            ctx.clip();
            ctx.lineWidth = t;
            ctx.strokeStyle = ctx.fillStyle;
            ctx.beginPath();
            if (c !== 0x2572) {
                ctx.moveTo(x + w, y);
                ctx.lineTo(x, y + h);
            }
            if (c !== 0x2571) {
                ctx.moveTo(x, y);
                ctx.lineTo(x + w, y + h);
            }
            ctx.stroke();
            ctx.restore();
            return true;
        }
        return false;
    }
    const W = [+arms[0], +arms[1], +arms[2], +arms[3]]; // up, right, down, left
    const thick = (k) => (k === 2 ? t * 2 : t);
    const g = t; // the gap of a double line, either side of the middle
    const mx = x + Math.floor(w / 2), my = y + Math.floor(h / 2);
    const vDouble = W[0] === 3 || W[2] === 3, hDouble = W[1] === 3 || W[3] === 3;
    // The widest line through the middle, so that arms of a corner meet.
    let T = 0;
    for (const k of W) if (k === 1 || k === 2) T = Math.max(T, thick(k));
    // Single and heavy arms.
    for (let a = 0; a < 4; a++) {
        const k = W[a];
        if (k !== 1 && k !== 2) continue;
        const s = thick(k);
        if (a === 0 || a === 2) {
            const left = mx - Math.floor(s / 2);
            // Alone on its axis across a double line, the arm stops at the line's near side.
            const stop = hDouble && W[2 - a] === 0;
            const reach = stop ? (a === 0 ? my - g : my + g) : a === 0 ? my - Math.floor(T / 2) + T : my - Math.floor(T / 2);
            if (a === 0) ctx.fillRect(left, y, s, reach - y);
            else ctx.fillRect(left, reach, s, y + h - reach);
        } else {
            const top = my - Math.floor(s / 2);
            const stop = vDouble && W[4 - a] === 0;
            const reach = stop ? (a === 3 ? mx - g : mx + g) : a === 3 ? mx - Math.floor(T / 2) + T : mx - Math.floor(T / 2);
            if (a === 3) ctx.fillRect(x, top, reach - x, s);
            else ctx.fillRect(reach, top, x + w - reach, s);
        }
    }
    // Double arms: two lines either side of the middle, each ending where it
    // meets the lines across it.
    for (let a = 0; a < 4; a++) {
        if (W[a] !== 3) continue;
        const horiz = a === 1 || a === 3;
        const dir = a === 1 || a === 2 ? 1 : -1;
        const c0 = horiz ? mx : my;
        for (const side of [-1, 1]) {
            const same = horiz ? W[side < 0 ? 0 : 2] : W[side < 0 ? 3 : 1];
            const other = horiz ? W[side < 0 ? 2 : 0] : W[side < 0 ? 1 : 3];
            let end;
            if (same === 3) end = c0 + dir * g;
            else if (other === 3) end = c0 - dir * g;
            else end = c0;
            const off = (horiz ? my : mx) + side * g - Math.floor(t / 2);
            const lo = dir > 0 ? end : (horiz ? x : y), hi = dir > 0 ? (horiz ? x + w : y + h) : end + t;
            if (horiz) ctx.fillRect(lo, off, hi - lo, t);
            else ctx.fillRect(off, lo, t, hi - lo);
        }
    }
    return true;
}

function arc(ctx, c, x, y, w, h, t) {
    const mx = x + Math.floor(w / 2) + (t % 2 ? 0.5 : 0), my = y + Math.floor(h / 2) + (t % 2 ? 0.5 : 0);
    const r = Math.min(w, h) / 2;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.lineWidth = t;
    ctx.strokeStyle = ctx.fillStyle;
    ctx.beginPath();
    // ╭ down and right, ╮ down and left, ╯ up and left, ╰ up and right.
    const down = c === 0x256d || c === 0x256e, right = c === 0x256d || c === 0x2570;
    const ey = down ? y + h : y, ex = right ? x + w : x;
    ctx.moveTo(mx, ey);
    ctx.arcTo(mx, my, ex, my, r);
    ctx.lineTo(ex, my);
    ctx.stroke();
    ctx.restore();
    return true;
}

function block(ctx, c, x, y, w, h) {
    const e8 = (n, len) => Math.round((len * n) / 8);
    if (c === 0x2580) ctx.fillRect(x, y, w, e8(4, h));
    else if (c >= 0x2581 && c <= 0x2588) {
        const k = e8(c - 0x2580, h);
        ctx.fillRect(x, y + h - k, w, k);
    } else if (c >= 0x2589 && c <= 0x258f) ctx.fillRect(x, y, e8(0x2590 - c, w), h);
    else if (c === 0x2590) {
        const k = e8(4, w);
        ctx.fillRect(x + k, y, w - k, h);
    } else if (c >= 0x2591 && c <= 0x2593) {
        const a = ctx.globalAlpha;
        ctx.globalAlpha = a * (c - 0x2590) * 0.25;
        ctx.fillRect(x, y, w, h);
        ctx.globalAlpha = a;
    } else if (c === 0x2594) ctx.fillRect(x, y, w, e8(1, h));
    else if (c === 0x2595) {
        const k = e8(1, w);
        ctx.fillRect(x + w - k, y, k, h);
    } else {
        const q = QUADS[c - 0x2596];
        const hw = e8(4, w), hh = e8(4, h);
        if (q & 1) ctx.fillRect(x, y, hw, hh);
        if (q & 2) ctx.fillRect(x + hw, y, w - hw, hh);
        if (q & 4) ctx.fillRect(x, y + hh, hw, h - hh);
        if (q & 8) ctx.fillRect(x + hw, y + hh, w - hw, h - hh);
    }
    return true;
}

// Braille: dots 1 to 3 and 7 down the left, 4 to 6 and 8 down the right.
function braille(ctx, bits, x, y, w, h) {
    const d = Math.max(1, Math.round(Math.min(w / 4, h / 8)));
    const col = [x + Math.round(w / 4 - d / 2), x + Math.round((3 * w) / 4 - d / 2)];
    const row = (i) => y + Math.round(((2 * i + 1) * h) / 8 - d / 2);
    const at = [[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2], [0, 3], [1, 3]];
    for (let i = 0; i < 8; i++) if (bits & (1 << i)) ctx.fillRect(col[at[i][0]], row(at[i][1]), d, d);
    return true;
}

// Powerline, U+E0B0 to U+E0BF: arrows (B0 to B3), half circles (B4 to B7) and the corner
// triangles and slants (B8 to BF), each filled to its cell's edges, or a line where the font has
// one (the odd ones), so that they meet the background of the cell beside them without a gap.
function powerline(ctx, c, x, y, w, h, t) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.beginPath();
    const line = (c & 1) === 1;
    if (c <= 0xe0b3) {
        const right = c === 0xe0b0 || c === 0xe0b1;
        const tip = right ? x + w : x, back = right ? x : x + w;
        ctx.moveTo(back, y);
        ctx.lineTo(tip, y + h / 2);
        ctx.lineTo(back, y + h);
        if (!line) ctx.closePath();
    } else if (c <= 0xe0b7) {
        // A half ellipse from the cell's straight edge to its far one.
        const right = c <= 0xe0b5;
        const cx = right ? x : x + w;
        ctx.ellipse(cx, y + h / 2, w, h / 2, 0, right ? -Math.PI / 2 : Math.PI / 2, right ? Math.PI / 2 : (3 * Math.PI) / 2);
        if (!line) ctx.closePath();
    } else {
        // B8 lower left, BA lower right, BC upper left, BE upper right; their lines the slant.
        const k = (c - 0xe0b8) >> 1;
        const corners = [[[x, y], [x + w, y + h], [x, y + h]], [[x + w, y], [x + w, y + h], [x, y + h]],
            [[x, y], [x + w, y], [x, y + h]], [[x, y], [x + w, y], [x + w, y + h]]][k];
        if (line) {
            const a = k === 0 || k === 3 ? [[x, y], [x + w, y + h]] : [[x + w, y], [x, y + h]];
            ctx.moveTo(...a[0]);
            ctx.lineTo(...a[1]);
        } else {
            ctx.moveTo(...corners[0]);
            ctx.lineTo(...corners[1]);
            ctx.lineTo(...corners[2]);
            ctx.closePath();
        }
    }
    if (line) {
        ctx.lineWidth = t;
        ctx.strokeStyle = ctx.fillStyle;
        ctx.stroke();
    } else {
        ctx.fill();
    }
    ctx.restore();
    return true;
}

const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

// raster draws one glyph white on a clear scratch canvas of two cells, for
// the atlas, from its top left corner: the character's own shape, or the
// font's glyph clipped to its cells and, when wider than them, scaled to fit.
// It says how much of the canvas it took and whether the glyph has colours
// of its own (an emoji), which are then drawn as they are. Nothing is read
// back from the canvas: on a GPU a read waits for the drawing, a glyph at a
// time, and the atlas takes the canvas itself.
export function raster(sc, m, text, cp, bold, italic, wide) {
    const w = m.cw * (wide ? 2 : 1), h = m.ch;
    sc.clearRect(0, 0, sc.canvas.width, sc.canvas.height);
    sc.fillStyle = '#ffffff';
    if (cp > 0 && shape(sc, cp, 0, 0, w, h)) return { w, h, color: false };
    sc.save();
    sc.beginPath();
    sc.rect(0, 0, w, h);
    sc.clip();
    sc.font = fontOf(m, bold, italic);
    sc.textBaseline = 'alphabetic';
    const tw = cp > 0 && cp < 0x80 ? m.advance : sc.measureText(text).width;
    if (tw > w + 0.5 && tw > 0) {
        const s = w / tw;
        sc.translate(0, m.baseline * (1 - s));
        sc.scale(s, s);
        sc.fillText(text, 0, m.baseline);
    } else {
        // A narrow glyph in a wide cell, an emoji's text form, sits in the middle.
        sc.fillText(text, wide && tw < w ? Math.floor((w - tw) / 2) : 0, m.baseline);
    }
    sc.restore();
    // By the text, not its pixels: a pictograph or a flag has colours of its own.
    return { w, h, color: !(cp > 0 && cp < 0x80) && EMOJI.test(text) };
}
