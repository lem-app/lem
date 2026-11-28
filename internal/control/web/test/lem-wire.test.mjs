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

// node --test internal/control/web/test/lem-wire.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FRAME_CONTRACT, parseStrictJSON, validateFrameMessage, WireError } from '../lem-wire.js';
import { CHANNELS, computeWire, loadSchema, loadWireVectors } from './wire-vectors.mjs';

const schema = loadSchema();
const vectors = loadWireVectors();

test('every wire vector is accepted or refused as it says', () => {
    const got = computeWire(schema, vectors);
    let n = 0;
    for (const [channel, cases] of Object.entries(vectors)) {
        for (const c of cases) {
            const r = got[`${channel}/${c.id}`];
            assert.equal(r.ok, c.ok, `${channel}/${c.id}`);
            if (c.ok) assert.equal(r.name, c.name, `${channel}/${c.id}`);
            n++;
        }
    }
    assert.ok(n > 500, `only ${n} cases`);
});

test('every schema message has an accepted vector', () => {
    for (const channel of CHANNELS) {
        const ok = new Set(vectors[channel].filter((c) => c.ok).map((c) => c.name));
        for (const name of Object.keys(schema.channels[channel].messages)) assert.ok(ok.has(name), `${channel}/${name}`);
    }
});

test('FRAME_CONTRACT is the schema\'s frame channel and its types', () => {
    assert.deepEqual(FRAME_CONTRACT.channels.frame, schema.channels.frame);
    for (const [name, t] of Object.entries(FRAME_CONTRACT.types)) assert.deepEqual(t, schema.types[name], name);
    assert.equal(FRAME_CONTRACT.max_depth, schema.max_depth);
});

test('validateFrameMessage accepts every accepted frame vector as a postMessage value', () => {
    for (const c of vectors.frame.filter((x) => x.ok)) {
        assert.equal(validateFrameMessage(JSON.parse(c.json)), c.name, c.id);
    }
});

test('validateFrameMessage refuses what structured clone can carry but the schema cannot', () => {
    const bad = [
        ['own __proto__', JSON.parse('{"v":1,"t":"prepare","__proto__":{}}')],
        ['case-folded keys', { v: 1, t: 'prepare', T: 'x' }],
        ['negative zero', { v: -0, t: 'prepare' }],
        ['float', { v: 1.5, t: 'prepare' }],
        ['class instance', Object.assign(new (class X {})(), { v: 1, t: 'prepare' })],
        ['array', [{ v: 1, t: 'prepare' }]],
        ['null', null],
        ['unknown t', { v: 1, t: 'open', url: 'https://evil.example' }],
        ['string v', { v: '1', t: 'prepare' }],
    ];
    for (const [what, v] of bad) assert.throws(() => validateFrameMessage(v), WireError, what);
});

test('a hostile, deeply nested frame message is refused without walking it', () => {
    let deep = {};
    for (let i = 0; i < 200000; i++) deep = { x: deep };
    assert.throws(() => validateFrameMessage({ v: 1, t: 'prepare', x: deep }), WireError);
    assert.throws(() => validateFrameMessage({ v: 1, t: 'ice', cid: deep, candidate: '' }), WireError);
});

test('parseStrictJSON refuses what the Go decoder refuses', () => {
    for (const s of ['{"a":1,"a":2}', '{"a":1,"A":2}', '{"a":1,"\\u0061":2}', '{"a":1.0}', '{"a":1e3}', '{"a":-1}',
        '{"a":01}', '{"a":"\\ud800"}', '{"a":"\\udc00"}', '{"a":"\\ud800\\u0041"}', '{"a":"\ud800"}', '{"a":{"b":{"c":{"d":{}}}}}', '[]', '{} {}', '{"a":1}x', '',
        '{"a":9007199254740992}', '{"a":"\u0001"}', '{"a" 1}', '{"a":tru}']) {
        assert.throws(() => parseStrictJSON(s), WireError, s);
    }
    assert.deepEqual({ ...parseStrictJSON(' {"a":[1,{"b":"\\u00e9\\ud83d\\ude00"}],"c":true,"d":null} ') },
        { a: [1, Object.assign(Object.create(null), { b: 'é\u{1f600}' })], c: true, d: null });
});
