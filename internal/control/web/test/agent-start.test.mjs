// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentStart, START } from '../agent-start.js';

const settle = () => new Promise((r) => setImmediate(r));

// A terminal whose shell is at its prompt, on a machine with the plugin; over says what is not so.
function setup({ what = 'start', text = 'hello', states = ['installed'], ...over } = {}) {
    const typed = [];
    const now = { opened: true, asks: true, agent: true, prompt: true, full: false, shown: undefined, opens: 0, ended: 0, ...over };
    const timers = new Map();
    let n = 0;
    const ask = {
        stream: { ask: async () => { const s = states.length > 1 ? states.shift() : states[0]; if (s === null) throw new Error('no'); return { state: s }; } },
        open: () => { now.opens++; },
    };
    const host = {
        opened: () => now.opened, asks: () => now.asks, ask: () => (now.loading ? null : ask), agent: () => now.agent,
        prompt: () => now.prompt, full: () => now.full, type: (l) => typed.push(l),
        show: (w) => { now.shown = w; }, ended: () => { now.ended++; },
    };
    const s = new AgentStart({ host, what, text, later: (fn, ms) => { timers.set(++n, { fn, ms }); return n; }, cancel: (t) => timers.delete(t) });
    const pass = (ms) => { for (const [k, t] of [...timers]) if (t.ms === ms && timers.delete(k)) t.fn(); };
    return { s, typed, now, pass };
}

test('types one fixed line, once, whatever the message is', async () => {
    for (const text of ['hello', '; id', '$(id)', '`id`', '\n', "'\"", '-p x', '\x1b[201~id\r', '\x03id\r']) {
        for (const [what, line] of [['start', 'claude\r'], ['resume', 'claude --resume\r']]) {
            const { s, typed } = setup({ what, text });
            await settle();
            s.step();
            s.step();
            s.type();
            assert.deepEqual(typed, [line], JSON.stringify(text));
        }
    }
});

test('what is no line of its own types nothing', async () => {
    for (const what of ['wait', 'toString', '__proto__', 'claude; id']) {
        const { s, typed, now } = setup({ what });
        await settle();
        s.step();
        s.type();
        assert.deepEqual(typed, [], what);
        assert.deepEqual(now.shown, { label: 'Waiting for Claude', text: 'hello', startable: false });
    }
});

test('waits for the stream and the prompt; with no prompt it types nothing, and the user may start it', async () => {
    const { s, typed, now, pass } = setup({ opened: false, prompt: false });
    await settle();
    assert.equal(now.shown.label, 'Starting Claude');
    now.opened = true;
    s.step();
    await settle();
    s.step();
    assert.deepEqual(typed, []);
    pass(START.prompt);
    assert.deepEqual(now.shown, { label: 'Claude was not started', text: 'hello', startable: true });
    now.prompt = true;
    s.step();
    assert.deepEqual(typed, [], 'too late: only a press starts it');
    s.type();
    s.type();
    assert.deepEqual(typed, ['claude\r']);
    assert.equal(now.shown.label, 'Waiting for Claude');
});

test('a program that has the whole screen is offered no Start', async () => {
    const { now, pass } = setup({ prompt: false, full: true });
    await settle();
    pass(START.prompt);
    assert.equal(now.shown.startable, false);
});

test('once the user has typed nothing is typed after them, and none is offered', async () => {
    const { s, typed, now } = setup({ prompt: false });
    await settle();
    s.typed();
    now.prompt = true;
    s.step();
    assert.deepEqual(typed, []);
    assert.deepEqual(now.shown, { label: 'Claude was not started', text: 'hello', startable: false });
});

test('a lost connection is waited for', async () => {
    const { s, typed, now, pass } = setup({ prompt: false });
    await settle();
    now.opened = false;
    pass(START.prompt);
    assert.equal(now.shown.label, 'Starting Claude');
    now.opened = now.prompt = true;
    s.step();
    assert.deepEqual(typed, ['claude\r']);
});

test('without the plugin its question comes first; left as it was, the message is not sent', async () => {
    for (const [states, label] of [[['not_installed', 'installed'], 'Waiting for Claude'], [['broken', 'broken'], 'Message not sent']]) {
        const { s, typed, now } = setup({ states: [...states] });
        await settle();
        assert.equal(now.opens, 1);
        s.step();
        assert.deepEqual(typed, []);
        s.answered();
        await settle();
        assert.deepEqual(typed, ['claude\r']);
        assert.equal(now.shown.label, label);
    }
});

test('Claude Code not found is said, and the shell says it too', async () => {
    const { typed, now } = setup({ states: ['no_claude'] });
    await settle();
    assert.deepEqual(typed, ['claude\r']);
    assert.equal(now.shown.label, 'Claude Code was not found');
});

test('an answer that never comes, or is refused, holds nothing up', async () => {
    const slow = setup({ loading: true });
    slow.pass(START.plugin);
    assert.deepEqual(slow.typed, ['claude\r']);
    const refused = setup({ states: [null] });
    await settle();
    assert.deepEqual(refused.typed, ['claude\r']);
});

test('let go of, it types nothing more', async () => {
    const { s, typed, now, pass } = setup({ prompt: false });
    await settle();
    s.end();
    now.prompt = true;
    s.step();
    pass(START.prompt);
    s.type();
    assert.deepEqual(typed, []);
    assert.equal(now.shown, null);
    assert.equal(now.ended, 1);
});
