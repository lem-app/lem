// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { canon, cells, CopyAssembler, RowsError, RowView } from '../rows.js';

const ROOT = new URL('../../../../', import.meta.url);
const vectors = JSON.parse(readFileSync(new URL('protocol/vectors/rows-v1.json', ROOT), 'utf8'));
const hex = (s) => Uint8Array.from(Buffer.from(s, 'hex'));
const digest = (v) => createHash('sha256').update(canon(v), 'utf8').digest('hex');

test('every accepted case makes the views the engine made', () => {
    assert.ok(vectors.accepted.length >= 7);
    for (const a of vectors.accepted) {
        const v = new RowView();
        a.frames.forEach((f, i) => {
            v.apply(hex(f));
            assert.equal(digest(v), a.digests[i], `${a.name}: frame ${i}`);
        });
    }
});

test('every refused case is refused, and the view stays as it was', () => {
    assert.ok(vectors.refused.length >= 40);
    for (const r of vectors.refused) {
        const v = new RowView();
        for (const f of r.before) v.apply(hex(f));
        const was = digest(v);
        assert.throws(() => v.apply(hex(r.frame)), RowsError, r.name);
        assert.equal(digest(v), was, r.name);
    }
});

test('a scroll is sent as a move, not as the rows again', () => {
    const a = vectors.accepted.find((c) => c.name === 'scrolling moves rows');
    const v = new RowView();
    v.apply(hex(a.frames[0]));
    const changed = v.apply(hex(a.frames[1]));
    // Four rows changed and one of them was sent: the frame is a move and a row.
    assert.deepEqual(changed, [0, 1, 2, 3]);
    // A move and a row, the epoch (8 bytes) and the digest every change carries in the vectors (4).
    assert.ok(hex(a.frames[1]).length < 52, `${hex(a.frames[1]).length} bytes`);
    assert.equal(cells(v.lines[3], v.cols).map((c) => c.text).join(''), 'five');
});

test('wide and joined characters are cells of their own', () => {
    const a = vectors.accepted.find((c) => c.name === 'wide and joined characters');
    const v = new RowView();
    for (const f of a.frames) v.apply(hex(f));
    const row = (y) => cells(v.lines[y], v.cols);
    assert.deepEqual(row(0).slice(0, 6).map((c) => [c.text, c.wide]), [['a', 0], ['漢', 1], ['', 2], ['字', 1], ['', 2], ['b', 0]]);
    assert.equal(row(1)[0].text, 'é');
    assert.equal(row(1)[2].text, '👍🏽');
});

// Frames of random bytes and frames broken from the vectors' are refused
// with RowsError alone, or read into a view no larger than they say.
test('nothing a sender writes gets past the bounds', () => {
    let seed = 0x9e3779b9;
    const rand = (n) => {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        return (seed >>> 0) % n;
    };
    const all = vectors.accepted.flatMap((a) => a.frames.map((f, i) => ({ before: a.frames.slice(0, i), frame: hex(f) })));
    let taken = 0;
    for (let k = 0; k < 20000; k++) {
        const c = all[rand(all.length)];
        const f = c.frame.slice();
        const n = 1 + rand(4);
        let b = f;
        for (let j = 0; j < n; j++) {
            const i = rand(b.length + 1);
            switch (rand(4)) {
            case 0: if (i < b.length) b[i] ^= 1 << rand(8); break;
            case 1: b = b.subarray(0, i); break;
            case 2: b = Uint8Array.from([...b.subarray(0, i), rand(256), ...b.subarray(i)]); break;
            default: if (i < b.length) b[i] = rand(256);
            }
        }
        const v = new RowView();
        for (const p of c.before) v.apply(hex(p));
        const was = digest(v);
        try {
            v.apply(b);
            taken++;
            assert.ok(v.cols <= 1000 && v.rows <= 1000 && v.lines.length === v.rows);
            for (const l of v.lines) assert.equal(cells(l, v.cols).length, v.cols);
        } catch (e) {
            if (!(e instanceof RowsError)) throw e;
            assert.equal(digest(v), was);
        }
    }
    assert.ok(taken > 0);
});

test('a frame comes together from its pieces, and an ack is twelve bytes', async () => {
    const { FrameAssembler, encodeAck, TAG_FRAMES } = await import('../rows.js');
    const a = vectors.accepted[0];
    const f = hex(a.frames[0]);
    const asm = new FrameAssembler();
    const cut = Math.floor(f.length / 2);
    assert.equal(asm.push(Uint8Array.from([TAG_FRAMES, 0, ...f.subarray(0, cut)])), null);
    const whole = asm.push(Uint8Array.from([TAG_FRAMES, 1, ...f.subarray(cut)]));
    assert.deepEqual(whole, f);
    assert.throws(() => asm.push(Uint8Array.of(9, 1)), RowsError);
    const ack = encodeAck(2 ** 33 + 5, 16.6, true);
    assert.equal(ack.length, 12);
    assert.equal(ack[11], 1);
    assert.equal(ack[0], 11);
    assert.equal(new DataView(ack.buffer).getBigUint64(1, true), BigInt(2 ** 33 + 5));
    assert.equal(new DataView(ack.buffer).getUint16(9, true), 17);
});

test('a copy that is not UTF-8 is refused as any piece not well formed, and the next is read', () => {
    const a = new CopyAssembler();
    assert.throws(() => a.push(Uint8Array.of(12, 1, 0xff, 0xfe)), RowsError);
    assert.deepEqual(a.push(Uint8Array.of(12, 1, 0x68, 0x69)), { text: 'hi' });
});

test('a copy\'s pieces read as the engine wrote them (terminal-frames-copy.json)', () => {
    const { cases } = JSON.parse(readFileSync(new URL('protocol/vectors/wire/terminal-frames-copy.json', ROOT), 'utf8'));
    assert.ok(cases.length >= 12);
    for (const c of cases) {
        const a = new CopyAssembler();
        if (!c.ok) {
            assert.throws(() => a.push(hex(c.hex)), RowsError, c.id);
            continue;
        }
        const got = a.push(hex(c.hex));
        if (!c.last) assert.equal(got, null, c.id);
        else if (c.too_long) assert.deepEqual(got, { tooLong: true }, c.id);
        else assert.deepEqual(got, { text: c.text }, c.id);
    }
});
