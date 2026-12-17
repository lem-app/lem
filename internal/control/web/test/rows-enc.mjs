// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A writer of row stream frames (version 1), for tests only: the engine's
// rowwire.go is the writer that ships. A run's text is its cells as rows.js
// reads them: '\x01漢' a wide cell, '\x00' an empty one, '\x03' and a
// character one more of the cell before.

const enc = new TextEncoder();

export function frame({
    key = true, epoch = 1, seq = 1, base = 0, cols, rows, cursor = { x: 0, y: 0, flags: 5, shape: 1 }, modes = 0, mouse = 0, kitty = 0,
    title = null, status = null, styles = [], links = [], moves = [], lines = [],
}) {
    const b = [];
    const u8 = (x) => b.push(x & 255);
    const uv = (x) => {
        do {
            let c = x % 128;
            x = Math.floor(x / 128);
            if (x > 0) c |= 128;
            b.push(c);
        } while (x > 0);
    };
    const bytes = (a) => {
        uv(a.length);
        for (const x of a) b.push(x);
    };
    const color = (c) => {
        if (!c) return u8(0);
        u8(c.tag);
        u8(c.r);
        if (c.tag === 2) {
            u8(c.g);
            u8(c.b);
        }
    };
    u8(1);
    u8((key ? 1 : 0) | (title !== null ? 2 : 0) | (status !== null ? 4 : 0));
    for (let i = 0, e = epoch; i < 8; i++, e = Math.floor(e / 256)) u8(e % 256);
    uv(seq);
    uv(base);
    uv(cols);
    uv(rows);
    uv(cursor.x);
    uv(cursor.y);
    u8(cursor.flags);
    u8(cursor.shape);
    uv(modes);
    u8(mouse);
    u8(kitty);
    if (title !== null) bytes(enc.encode(title));
    if (status !== null) bytes(enc.encode(status));
    uv(styles.length);
    for (const s of styles) {
        uv(s.attrs ?? 0);
        color(s.fg);
        color(s.bg);
        color(s.ul);
    }
    uv(links.length);
    for (const l of links) bytes(enc.encode(l));
    uv(moves.length + lines.length);
    for (const [src, dst, n] of moves) {
        u8(1);
        uv(src);
        uv(dst);
        uv(n);
    }
    for (const l of [...lines].sort((p, q) => p.y - q.y)) {
        u8(2);
        uv(l.y);
        u8(l.flags ?? 0);
        uv(l.runs.length);
        for (const r of l.runs) {
            uv(r.style ?? 0);
            uv(r.link ?? 0);
            bytes(enc.encode(r.text));
        }
    }
    return Uint8Array.from(b);
}

// screen is a key frame of plain text: a line of text a row.
export function screen(cols, rows, text, opts = {}) {
    const lines = [];
    text.forEach((t, y) => {
        if (t.length) lines.push({ y, flags: opts.flags?.[y] ?? 0, runs: [{ text: t }] });
    });
    return frame({ cols, rows, lines, ...opts });
}
