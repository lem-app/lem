// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// node --test internal/control/web/test/view.test.mjs
//
// term.js's view mode (ADR-0010 §7.2), its pure parts: the mode a
// connection's offer asks for, the one tag a view sends, the sizes the
// engine gives (the SYN reply's, tag 7 against the shared vectors), and the
// font a view is drawn in. The browser behaviour is web/tests-runtime/tests/specs/view.spec.ts.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
    SizeHold, VIEW_FONT_MIN, VIEW_SIZE_GAP, VIEW_SIZE_HELD_MAX, fitFont, sessionMode, sizeMessage, streamEndMessage, synHistory,
    synSize, viewSends, viewSizeMessage,
} from '../term.js';
import { validateFrameMessage } from '../lem-wire.js';

const ROOT = new URL('../../../../', import.meta.url);
const vectors = JSON.parse(readFileSync(new URL('protocol/vectors/wire/terminal-size.json', ROOT), 'utf8'));
const bytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
const text = (s) => new TextEncoder().encode(s);

test("sessionMode: view only when the connection's offer said so; absent is control", () => {
    assert.equal(sessionMode({ cid: 'c', mode: 'view' }), 'view');
    assert.equal(sessionMode({ cid: 'c', mode: 'control' }), 'control');
    assert.equal(sessionMode({ cid: 'c' }), 'control');
    assert.equal(sessionMode(null), 'control');
});

test('[secure] viewSends: a view frame sends history requests (tag 6) and no other tag', () => {
    for (let tag = 0; tag < 256; tag++) assert.equal(viewSends(tag), tag === 6, String(tag));
});

test('tag 7: the frame accepts exactly the vectors marked ok, with their size', () => {
    let ok = 0;
    for (const c of vectors.cases) {
        const z = sizeMessage(bytes(c.hex));
        if (c.ok) {
            ok++;
            assert.deepEqual(z, { cols: c.cols, rows: c.rows }, c.id);
        } else {
            assert.equal(z, null, c.id);
        }
    }
    assert.ok(ok >= 3 && vectors.cases.length >= 8);
    // A view into a longer buffer, at an offset, reads the same.
    const b = new Uint8Array(9);
    b.set(bytes('0750001800'), 2);
    assert.deepEqual(sizeMessage(b.subarray(2, 7)), { cols: 80, rows: 24 });
});

test("synSize: the view SYN reply's cols and rows, each 2 to 1000, or null", () => {
    assert.deepEqual(synSize(text('{"history":true,"copy":true,"cols":97,"rows":31}')), { cols: 97, rows: 31 });
    for (const bad of ['', '{}', '{"cols":97}', '{"cols":1,"rows":31}', '{"cols":97,"rows":1001}', '{"cols":"97","rows":31}',
        '{"cols":97.5,"rows":31}', 'null', '[97,31]']) {
        assert.equal(synSize(text(bad)), null, bad);
    }
});

test("synHistory: a view's reply carries history without scroll", () => {
    assert.equal(synHistory(text('{"history":true,"cols":80,"rows":24}'), true), true);
    assert.equal(synHistory(text('{"history":true,"cols":80,"rows":24}')), false);
    assert.equal(synHistory(text('{"cols":80,"rows":24}'), true), false);
    assert.equal(synHistory(text('{"scroll":true,"history":true}'), true), true);
});

test('fitFont: the largest half pixel that fits, or null when the floor does not', () => {
    // Font size s gives columns 0.6 s wide.
    const fits = (s) => Math.floor(870 / (0.6 * s)) >= 100;
    assert.equal(fitFont(fits, VIEW_FONT_MIN, 14), 14);
    const tight = (s) => Math.floor(500 / (0.6 * s)) >= 100;
    assert.equal(fitFont(tight, VIEW_FONT_MIN, 14), 8);
    assert.equal(fitFont(() => false, VIEW_FONT_MIN, 14), null);
    assert.equal(fitFont(() => true, VIEW_FONT_MIN, 14), 14);
    assert.equal(fitFont(() => true, 14, 14), 14);
    // Never above hi, never below lo, always a half pixel.
    const asked = [];
    assert.equal(fitFont((s) => { asked.push(s); return s <= 9.5; }, 4, 28), 9.5);
    assert.ok(asked.every((s) => s >= 4 && s <= 28 && Number.isInteger(s * 2)));
});

test('[secure] view_size: the frame\'s cid and a size in 2..1000, numbers only, valid on the frame channel; else nothing', () => {
    const cid = 'BwcHBwcHBwcHBwcHBwcHBw';
    const m = viewSizeMessage(cid, { cols: 120, rows: 40 });
    assert.deepEqual(m, { v: 1, t: 'view_size', cid, cols: 120, rows: 40 });
    assert.equal(validateFrameMessage(m), 'view_size');
    for (const bad of [{ cols: 1, rows: 24 }, { cols: 1001, rows: 24 }, { cols: 80, rows: 65535 }, { cols: 80.5, rows: 24 },
        { cols: '80', rows: 24 }, { cols: 80 }, null, undefined]) {
        assert.equal(viewSizeMessage(cid, bad), null, JSON.stringify(bad));
    }
    assert.equal(viewSizeMessage(undefined, { cols: 80, rows: 24 }), null);
    // Whatever else the size carries stays behind.
    assert.deepEqual(Object.keys(viewSizeMessage(cid, { cols: 80, rows: 24, note: '<b>x</b>' })), ['v', 't', 'cid', 'cols', 'rows']);
    // Every tag 7 the frame accepts makes a valid view_size.
    for (const c of vectors.cases.filter((x) => x.ok)) {
        assert.equal(validateFrameMessage(viewSizeMessage(cid, sizeMessage(bytes(c.hex)))), 'view_size', c.id);
    }
});

test('[secure] stream_end: refused before the SYN reply, ended after; an enum, never the engine\'s words', () => {
    const cid = 'BwcHBwcHBwcHBwcHBwcHBw';
    assert.deepEqual(streamEndMessage(cid, false), { v: 1, t: 'stream_end', cid, reason: 'refused' });
    assert.deepEqual(streamEndMessage(cid, true), { v: 1, t: 'stream_end', cid, reason: 'ended' });
    assert.deepEqual(streamEndMessage(cid, 'viewing ended: a key binding'), { v: 1, t: 'stream_end', cid, reason: 'refused' });
    assert.equal(validateFrameMessage(streamEndMessage(cid, true)), 'stream_end');
    assert.equal(streamEndMessage(null, true), null);
});

// A SizeHold on a clock the test moves: what it delivered, in order (a
// tag 7 delivered counts as passed on, as the frame's streamData does).
function heldClock({ max = VIEW_SIZE_HELD_MAX, stop = () => false } = {}) {
    const c = { t: 0, timers: [], out: [] };
    const h = new SizeHold((f) => {
        if (stop(f)) return false;
        c.out.push(f.n);
        if (f.size) h.sized();
        return true;
    }, {
        max,
        now: () => c.t,
        setTimer: (fn, ms) => { c.timers.push({ at: c.t + ms, fn }); return c.timers.length; },
        clearTimer: (id) => { if (id > 0) c.timers[id - 1].fn = null; },
    });
    c.h = h;
    c.take = (n, size = false) => h.take({ n, size }, size);
    c.advance = (ms) => {
        c.t += ms;
        for (const x of c.timers) {
            if (x.fn !== null && x.at <= c.t) {
                const fn = x.fn;
                x.fn = null;
                fn();
            }
        }
    };
    return c;
}

test('SizeHold: a tag 7 within the gap of the last holds the frames after it until the gap is up, in order', () => {
    const c = heldClock();
    c.take(1, true); // the first: passed on
    c.take(2);
    c.advance(10);
    c.take(3, true); // 10 ms after the last: held
    c.take(4);
    c.take(5, true);
    assert.deepEqual(c.out, [1, 2]);
    c.advance(VIEW_SIZE_GAP - 11);
    assert.deepEqual(c.out, [1, 2], 'released before the gap was up');
    c.advance(1);
    assert.deepEqual(c.out, [1, 2, 3, 4, 5]);
    // A tag 7 past the gap goes straight on.
    c.advance(VIEW_SIZE_GAP);
    c.take(6, true);
    c.take(7);
    assert.deepEqual(c.out, [1, 2, 3, 4, 5, 6, 7]);
});

test('[secure] SizeHold: past VIEW_SIZE_HELD_MAX held frames they all go on at once, in order; a flood holds no more', () => {
    assert.ok(VIEW_SIZE_HELD_MAX >= 16 && VIEW_SIZE_HELD_MAX <= 4096);
    const c = heldClock();
    c.take(0, true);
    c.take(1, true); // held: the hold starts
    for (let i = 2; i <= VIEW_SIZE_HELD_MAX; i++) c.take(i);
    assert.equal(c.out.length, 1, 'the frames up to the cap wait');
    assert.equal(c.h.held.length, VIEW_SIZE_HELD_MAX);
    c.take(VIEW_SIZE_HELD_MAX + 1); // one more: everything goes, at once, with no time passing
    assert.deepEqual(c.out, Array.from({ length: VIEW_SIZE_HELD_MAX + 2 }, (_, i) => i), 'the cap released them, in order');
    assert.equal(c.h.held, null);
    // A flood of output and tag 7s, all at one instant: never more than
    // the cap held, nothing lost or reordered.
    let n = VIEW_SIZE_HELD_MAX + 2;
    for (let i = 0; i < 20 * VIEW_SIZE_HELD_MAX; i++, n++) {
        c.take(n, i % 7 === 0);
        assert.ok((c.h.held?.length ?? 0) <= VIEW_SIZE_HELD_MAX, `held ${c.h.held?.length}`);
    }
    c.advance(VIEW_SIZE_GAP);
    assert.deepEqual(c.out, Array.from({ length: n }, (_, i) => i));
    // The timer of a hold the cap released does not fire on a later one.
    assert.equal(c.timers.filter((x) => x.fn !== null).length, 0);
});

test('SizeHold: held frames stop at the first whose stream has ended, and drop holds nothing', () => {
    const c = heldClock({ stop: (f) => f.n >= 4 });
    c.take(1, true);
    c.take(2, true);
    c.take(3);
    c.take(4);
    c.take(5);
    c.advance(VIEW_SIZE_GAP);
    assert.deepEqual(c.out, [1, 2, 3]);
    const d = heldClock();
    d.take(1, true);
    d.take(2, true);
    d.take(3);
    d.h.drop();
    d.advance(VIEW_SIZE_GAP);
    assert.deepEqual(d.out, [1]);
    assert.equal(d.h.held, null);
});
