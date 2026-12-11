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
import {
    FRAME_CONTRACT, acceptFrameEvent, appFirstPath, appPathError, iceCandidateInit, parseStrictJSON, sanitizeText, validate, validateFrameMessage, validateType, WireError,
} from '../lem-wire.js';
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

const frameOK = (name) => JSON.parse(vectors.frame.find((c) => c.ok && c.name === name).json);

test('sparse arrays are refused (structured clone can carry holes)', () => {
    const offer = frameOK('offer');
    // eslint-disable-next-line no-sparse-arrays
    assert.throws(() => validateFrameMessage({ ...offer, ice_servers: [, ] }), WireError);
    // eslint-disable-next-line no-sparse-arrays
    assert.throws(() => validateFrameMessage({ ...offer, ice_servers: [{ urls: [, ] }] }), WireError);
});

test('the frame cap applies to postMessage values (review W11)', () => {
    const offer = frameOK('offer');
    // Within the 64 KiB SDP cap, but CR LF take two bytes each in JSON.
    const sdp = 'v=0\r\n' + '\r\n'.repeat(30000);
    assert.ok(new TextEncoder().encode(sdp).length <= 65536);
    assert.throws(() => validateFrameMessage({ ...offer, sdp }), WireError);
});

test('negative zero is refused where zero is allowed (review W14)', () => {
    assert.throws(() => validate(schema, 'control', null, { type: 'heartbeat', v: 1, id: '01JDX5Q0Z8K3M4N5P6R7S8T9AA', ts: -0 }), WireError);
    assert.equal(validate(schema, 'control', null, { type: 'heartbeat', v: 1, id: '01JDX5Q0Z8K3M4N5P6R7S8T9AA', ts: 0 }), 'heartbeat');
});

test('init: kind agrees with the resource prefix, upstream for apps only', () => {
    const term = frameOK('init');
    assert.equal(validateFrameMessage(term), 'init');
    const app = JSON.parse(vectors.frame.find((c) => c.id === 'init-app').json);
    assert.equal(validateFrameMessage(app), 'init');
    assert.throws(() => validateFrameMessage({ ...term, kind: 'app' }), WireError);
    assert.throws(() => validateFrameMessage({ ...term, upstream: { port: 80, family: 'v4' } }), WireError);
    const { upstream, ...noUp } = app;
    assert.ok(upstream);
    assert.throws(() => validateFrameMessage(noUp), WireError);
});

test('acceptFrameEvent checks source, origin and ports before the schema', () => {
    const win = {};
    const origin = 'https://app.lem.example';
    const data = frameOK('prepare');
    assert.equal(acceptFrameEvent({ source: win, origin, ports: [], data }, { source: win, origin }), 'prepare');
    for (const [what, ev] of [
        ['other window', { source: {}, origin, ports: [], data }],
        ['other origin', { source: win, origin: 'https://evil.example', ports: [], data }],
        ['a port', { source: win, origin, ports: [{}], data }],
        ['bad data', { source: win, origin, ports: [], data: { v: 1, t: 'open' } }],
    ]) assert.throws(() => acceptFrameEvent(ev, { source: win, origin }), WireError, what);
    assert.throws(() => acceptFrameEvent({ source: win, origin, ports: [], data }, {}), WireError, 'no expectations');
});

test('ICE candidates go to m-line 0', () => {
    assert.deepEqual(iceCandidateInit('candidate:1 1 udp 1 192.0.2.1 1 typ host'),
        { candidate: 'candidate:1 1 udp 1 192.0.2.1 1 typ host', sdpMid: '0', sdpMLineIndex: 0 });
});

test('validateType: app.discover\'s opened answer (app_discovery) as the Go side checks it', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const path = fileURLToPath(new URL('../../../../protocol/app-discover-v1-vectors.json', import.meta.url));
    const vec = JSON.parse(readFileSync(path, 'utf8'));
    for (const c of vec.cases) assert.equal(validateType(schema, 'app_discovery', JSON.parse(c.plaintext)), 'app_discovery', c.id);
    const one = (l) => ({ v: 1, listeners: [{ port: 1, addr: '127.0.0.1', foreign: false, ...l }], truncated: false });
    assert.equal(validateType(schema, 'app_discovery', one({ title: '<script>alert(1)</script>' })), 'app_discovery');
    for (const bad of [
        one({ title: 'a‮b' }), one({ title: 'a\u0007b' }), one({ title: 'x'.repeat(121) }), one({ cmdline: 'x' }),
        one({ addr: '10.0.0.1' }), one({ process: 'café' }),
        { v: 1, listeners: Array.from({ length: 201 }, () => one({}).listeners[0]), truncated: true },
    ]) assert.throws(() => validateType(schema, 'app_discovery', bad), WireError);
    assert.throws(() => validateType(schema, 'no_such_type', {}), WireError);
});


// ADR-0014 §3.2, §6: the content frame's first document. The second check,
// after the contract's pattern, is the URL parser's: a path it would rewrite is not opened.
test('[secure] appFirstPath: a path the URL parser rewrites opens the front page, though the contract pattern takes it', () => {
    const O = 'https://asm3vct53mexzblbhcgon.u.lem.test';
    // These match the pattern; resolved, they are another path and query.
    for (const p of ['/a?', '/a"b', '/a<b>', '/a{b}', '/a`b', '/a^b?x"y']) {
        assert.equal(appPathError(p), null, p);
        assert.equal(appFirstPath(p, O), '/', p);
    }
    // What the parser keeps as given is opened as given.
    for (const p of ['/', '/media/item%20one?play=1&t=30', '/?q=/__bb/x', '/a/b/c.d', '/%E2%9C%93/__bb/..x']) {
        assert.equal(appFirstPath(p, O), p, p);
    }
    // No path, or one the pattern refuses (a % that could spell a reserved
    // prefix too): the front page.
    for (const p of [undefined, '', '/__bb/start', '/%5F%5Fbb/start', '/__%62b/x', '/__bitbang__/x', '/x#y', '//evil.test/x', 'https://evil.test/', '/x/../__lem/x']) {
        assert.equal(appFirstPath(p, O), '/', String(p));
    }
});

// Go's SanitizeText (internal/protocol/wire, TestSanitizeText), the same
// cases and more: what comes out is always accepted as text.
test('[secure] sanitizeText drops what the text format refuses and cuts at a character boundary, as Go does', () => {
    const cases = [
        ['Ada Lovelace', 'Ada Lovelace'],
        ['می‌خواهم', 'میخواهم'],
        ['A\u001b[31mB‮', 'A[31mB'],
        ['\u{1f469}‍\u{1f4bb}', '\u{1f469}\u{1f4bb}'],
        ['bad\ud800utf8', 'badutf8'],
        ['a⁦b⁩c‏d­e﻿f\u{e0041}g', 'abcdefg'],
    ];
    for (const [input, want] of cases) {
        const got = sanitizeText(input, 128);
        assert.equal(got, want, JSON.stringify(input));
        assert.equal(validateFrameMessage({ v: 1, t: 'title', s: got }), 'title');
    }
    assert.equal(sanitizeText('ééé', 5), 'éé');
    assert.equal(sanitizeText('ab\u{1f600}', 5), 'ab');
    assert.equal(sanitizeText('', 5), '');
});
