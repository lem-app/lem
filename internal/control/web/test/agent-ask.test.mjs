// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ASK, PressGuard, SetupStream, changeRows, plainText, setupAnswer, setupFailure } from '../agent-ask.js';
import { synAgentSetup } from '../term.js';

const plan = { action: 'install', settings: '/s', folder: '/f', changes: [{ path: ['a', 'b'], new: true }], digest: 'a'.repeat(64) };

test('an answer that is not whole is none', () => {
    const doc = (v) => setupAnswer(JSON.stringify(v));
    assert.deepEqual(doc({ state: 'not_installed', plan }).plan, plan);
    assert.equal(doc({ state: 'installed' }).state, 'installed');
    for (const bad of [null, [], {}, { state: 'else' }, { state: 'installed', error: 1 }, { state: 'installed', plan: null },
        ...[{ action: 'x' }, { settings: 1 }, { folder: undefined }, { target: 1 }, { digest: 'A'.repeat(64) }, { digest: undefined },
            { changes: {} }, { changes: [null] }, { changes: [{ path: ['a'] }] }, { changes: [{ path: ['a', 1] }] }]
            .map((m) => ({ state: 'not_installed', plan: { ...plan, ...m } }))]) {
        assert.equal(doc(bad), null, JSON.stringify(bad));
    }
    assert.equal(setupAnswer('{'), null);
});

test('rows say what comes, what goes and where, with nothing hidden', () => {
    assert.deepEqual(changeRows([{ path: ['p', 'k'], old: false, new: { a: 'x\u202ey' } }]),
        [[' ', '"p": {'], ['-', '  "k": false'], ['+', '  "k": {'], ['+', '    "a": "x\ufffdy"'], ['+', '  }'], [' ', '}']]);
});

test('what cannot be seen in a path is marked, and nothing else', () => {
    for (const c of ['\t', '\n', '\u00ad', '\u034f', '\u3164', '\u202e', '\u200b', '\ufe0f', '\u{e0100}', '\u{e0041}']) {
        assert.equal(plainText(`/a${c}b`), '/a\ufffdb', c.codePointAt(0).toString(16));
    }
    assert.equal(plainText('/home/é 日本/😀 b'), '/home/é 日本/😀 b');
});

test('every refusal of the engine has words of its own', () => {
    const codes = ['busy', 'no_claude', 'old_claude', 'not_installed', 'settings_invalid', 'settings_unsafe', 'conflict', 'not_found', 'disconnected', 'failed'];
    assert.equal(new Set(codes.map(setupFailure)).size, codes.length);
});

test('a yes is a trusted press begun once the question had been there for a moment', () => {
    const g = new PressGuard();
    const real = (after) => ({ isTrusted: true, timeStamp: 1000 + after });
    const enter = { ...real(900), key: 'Enter', repeat: false };
    assert.equal(g.click(real(900)), false, 'nothing shown yet');
    g.shown(1000);
    assert.equal(g.click(real(ASK.settle - 1)), false, 'too soon');
    g.press(real(ASK.settle - 1));
    assert.equal(g.click(real(900)), false, 'begun too soon');
    g.press(real(-5));
    assert.equal(g.click(real(900)), false, 'begun before it was shown');
    assert.equal(g.click({ isTrusted: false, timeStamp: 1900 }), false, 'a script');
    assert.equal(g.key({ ...enter, repeat: true }), false, 'a key held down');
    assert.equal(g.key({ key: 'a', repeat: true }), true);
    assert.equal(g.key(enter), true);
    assert.equal(g.click(real(950)), true);
    g.hidden();
    assert.equal(g.click(real(5000)), false, 'out of sight');
    // Held from before it was shown, or over a change of what is shown, and let go late.
    g.hidden();
    g.press(real(-5));
    g.shown(1000);
    assert.equal(g.click(real(900)), false, 'begun before it was shown, let go after');
    g.press(real(900));
    g.hidden();
    g.shown(1000);
    assert.equal(g.click(real(950)), false, 'begun at what was there before');
    g.press(real(960));
    assert.equal(g.click(real(970)), true);
});

test('the stream: one ask each, its parts joined, its end and its refusals', async () => {
    const sent = [];
    const calls = [];
    let n = 1;
    const swsp = { newStreamId: () => n++, openCredit() {}, dropCredit: (id) => calls.push(`drop ${id}`), onArrived() {},
        send: (id, flags, text) => { sent.push(JSON.parse(text)); return true; }, resetStream: (id) => calls.push(`reset ${id}`) };
    const s = new SetupStream(() => 'trm_x');
    await assert.rejects(s.ask('state'), { code: 'disconnected' });
    s.swsp = swsp;
    const bytes = new TextEncoder().encode('{"state":"broken","why":"é"}');
    const got = s.ask('install', 'd');
    assert.deepEqual(sent, [{ type: 'agent-setup', resource: 'trm_x', do: 'install', digest: 'd' }]);
    s.onFrame({ streamId: 1, flags: 1, payload: new Uint8Array(0) });
    for (let i = 0; i < bytes.length; i++) s.onFrame({ streamId: 1, flags: 0, payload: bytes.slice(i, i + 1) });
    s.onFrame({ streamId: 1, flags: 4, payload: new Uint8Array(0) });
    assert.deepEqual(await got, { state: 'broken', why: 'é' });
    assert.equal(s.owns(1), false);
    const refused = s.ask('state');
    s.onReset(2, 'not_found');
    await assert.rejects(refused, { code: 'not_found' });
    const long = s.ask('state');
    s.onFrame({ streamId: 3, flags: 0, payload: new Uint8Array(ASK.maxBytes + 1) });
    await assert.rejects(long, { code: 'failed' });
    assert.ok(calls.includes('reset 3'));
    const dropped = s.ask('state');
    s.endAll();
    await assert.rejects(dropped, { code: 'disconnected' });
    s.swsp = { ...swsp, send: () => false };
    await assert.rejects(s.ask('state'), { code: 'disconnected' });
});

test('the SYN reply offers it only by saying so', () => {
    const of = (s) => synAgentSetup(new TextEncoder().encode(s));
    assert.equal(of('{"agent_setup":true}'), true);
    for (const s of ['', '{}', 'null', '{"agent_setup":1}', '{"agent":true}']) assert.equal(of(s), false, s);
});
