// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Ask, answerCanon, decodeAnswer, encodeAsk, RowsError } from '../rows.js';

const ROOT = new URL('../../../../', import.meta.url);
const vectors = JSON.parse(readFileSync(new URL('protocol/vectors/rows-history-v1.json', ROOT), 'utf8'));
const hex = (s) => Uint8Array.from(Buffer.from(s, 'hex'));
const toHex = (b) => Buffer.from(b).toString('hex');
const digest = (a) => createHash('sha256').update(answerCanon(a), 'utf8').digest('hex');

test('every ask is written as the engine reads it', () => {
    assert.ok(vectors.asks.length >= 4);
    for (const a of vectors.asks) assert.equal(toHex(encodeAsk(a.ask)), a.hex, a.name);
});

test('asks that cannot be sent are not written', () => {
    for (const a of [{ kind: Ask.page, id: 1, layout: 0, from: 0, count: 0 }, { kind: Ask.page, id: 1, layout: 0, from: 0, count: 257 },
        { kind: Ask.find, id: 1, layout: 0, needle: '' }, { kind: Ask.find, id: 1, layout: 0, needle: 'a\x1bb' },
        { kind: Ask.find, id: 1, layout: 0, needle: 'n'.repeat(257) }, { kind: 9, id: 1, layout: 0 }]) {
        assert.throws(() => encodeAsk(a), RowsError, JSON.stringify(a));
    }
});

test('every answer reads as the engine wrote it', () => {
    assert.ok(vectors.answers.length >= 6);
    for (const a of vectors.answers) assert.equal(digest(decodeAnswer(hex(a.hex))), a.digest, a.name);
});

test('every refused answer is refused', () => {
    assert.ok(vectors.refused_answers.length >= 14);
    for (const a of vectors.refused_answers) assert.throws(() => decodeAnswer(hex(a.hex)), RowsError, a.name);
});

test('answers broken at random are refused with RowsError alone', () => {
    let seed = 0x2545f491;
    const rand = (n) => {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        return (seed >>> 0) % n;
    };
    let taken = 0;
    for (let k = 0; k < 20000; k++) {
        const b = hex(vectors.answers[rand(vectors.answers.length)].hex);
        const i = rand(b.length);
        switch (rand(3)) {
        case 0: b[i] ^= 1 << rand(8); break;
        case 1: b[i] = rand(256); break;
        default: b[i] = 0x80 | rand(128);
        }
        try {
            const a = decodeAnswer(b);
            taken++;
            if (a.lines) for (const l of a.lines) assert.ok(l.runs.length <= a.cols);
        } catch (e) {
            if (!(e instanceof RowsError)) throw e;
        }
    }
    assert.ok(taken > 0);
});
