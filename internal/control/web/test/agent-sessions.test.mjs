// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SESSIONS, SessionsStream, lineText, sessionList } from '../agent-sessions.js';
import { FLAG_DAT, FLAG_FIN, FLAG_SYN } from '../connection.js';
import { validateFrameMessage } from '../lem-wire.js';

const T = (n) => `trm_01JDX5Q0Z8K3M4N5P6R7S8T9${String(n).padStart(2, '0')}`;
const row = (over = {}) => ({ terminal: T(1), title: 'Fix the login', folder: '/home/u/shop', state: 'working', since: 5, ...over });
const line = (sessions, more = false) => `${JSON.stringify({ sessions, more })}\n`;
const enc = (s) => new TextEncoder().encode(s);

class FakeChannel {
    constructor() {
        this.next = 1;
        this.opened = [];
        this.resets = [];
        this.takes = true;
    }
    newStreamId() { return this.next++; }
    openCredit() {}
    dropCredit() {}
    onArrived() {}
    send(id, flags, payload) {
        this.opened.push({ id, flags, syn: JSON.parse(payload) });
        return this.takes;
    }
    resetStream(id, code) { this.resets.push({ id, code }); }
}

function setup() {
    const swsp = new FakeChannel();
    const posted = [];
    const timers = new Map();
    let at = 0;
    let n = 0;
    const s = new SessionsStream({
        resource: () => T(0),
        // What the dashboard would not take is not told: its gate would drop the message whole.
        post: (m) => { validateFrameMessage(m); posted.push(m); },
        later: (fn, ms) => { timers.set(++n, { fn, at: at + ms, ms }); return n; },
        cancel: (t) => timers.delete(t), now: () => at,
    });
    const tick = (ms) => {
        at += ms;
        for (const [k, t] of [...timers]) if (t.at <= at && timers.delete(k)) t.fn();
    };
    const frame = (b, flags = FLAG_DAT) => s.onFrame({ streamId: s.s.id, flags, payload: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
    const say = (text) => frame(enc(text));
    return { swsp, posted, timers, tick, s, frame, say };
}
const asked = () => {
    const x = setup();
    x.s.want(true);
    x.s.connect(x.swsp);
    x.frame(enc('{"v":1}'), FLAG_SYN);
    return x;
};

test('nothing is asked of the machine until the dashboard asks, whichever comes first', () => {
    const a = setup();
    a.s.connect(a.swsp);
    assert.deepEqual(a.swsp.opened, []);
    a.s.want(true);
    a.s.want(true);
    assert.deepEqual(a.swsp.opened, [{ id: 1, flags: FLAG_SYN, syn: { type: 'sessions', resource: T(0), v: 1 } }]);
    const b = setup();
    b.s.want(true);
    assert.deepEqual(b.swsp.opened, []);
    b.s.connect(b.swsp);
    assert.equal(b.swsp.opened.length, 1);
    b.s.want(false);
    assert.deepEqual(b.swsp.resets, [{ id: 1, code: 'cancelled' }]);
    assert.equal(b.s.owns(1), false);
    assert.deepEqual(b.posted, []);
});

test('a list is told whole, joined across frames cut anywhere, also inside a character', () => {
    const { posted, frame } = asked();
    const all = enc(line([row({ title: 'né 日本' })], true));
    for (let i = 0; i < all.length; i++) frame(all.slice(i, i + 1));
    assert.deepEqual(posted, [{ v: 1, t: 'sessions', s: 'list', sessions: [row({ title: 'né 日本' })], more: true }]);
});

test('a machine that changes its mind without end is told at the rate, the last word last', () => {
    const { posted, say, tick, timers } = asked();
    for (let i = 0; i < 100; i++) {
        say(line([row({ since: i })]));
        tick(10);
    }
    assert.ok(posted.length <= 1000 / SESSIONS.every + 1, `${posted.length} lists in a second`);
    tick(SESSIONS.every);
    assert.equal(posted.at(-1).sessions[0].since, 99);
    assert.equal(timers.size, 0);
});

// Planted: what an agent could call its session to look like more than one line of plain text, or
// to turn around what the dashboard writes beside it.
test('titles and folders are plain text of their size before they leave the frame', () => {
    const bad = 'a\u001b[31m\u0007\u009b\u202eb\u2067\u200b\u00ad\u{e0041}c';
    const l = sessionList(line([row({ title: `${bad}\nd\te`, folder: `/${bad}` })]));
    assert.deepEqual([l.sessions[0].title, l.sessions[0].folder], ['a[31mbc d e', '/a[31mbc']);
    const long = sessionList(line([row({ title: 'é'.repeat(5000), folder: `/${'日'.repeat(5000)}` })])).sessions[0];
    assert.equal(enc(long.title).length, SESSIONS.title);
    assert.ok(enc(long.folder).length <= SESSIONS.folder);
    assert.equal(lineText('  a \n\n b  ', 120), 'a b');
    // Markup is text like any other.
    assert.equal(sessionList(line([row({ title: '<img src=x onerror=alert(1)>' })])).sessions[0].title, '<img src=x onerror=alert(1)>');
});

test('a row that is not as it should be is left out, and nothing more of any goes on', () => {
    const odd = [null, 7, [], {}, row({ terminal: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1' }), row({ terminal: `${T(1)}/../x` }), row({ state: 'Allow?' }), row({ title: 7 }),
        row({ folder: null }), row({ since: -1 }), row({ since: 1.5 }), row({ since: '5' })];
    const l = sessionList(line([...odd, row({ prompt: 'rm -rf /', html: '<b>' })]));
    assert.deepEqual(l, { sessions: [row()], more: false });
    const many = sessionList(line(Array.from({ length: 80 }, (_, i) => row({ terminal: T(i % 32 + 10) }))));
    assert.equal(many.sessions.length, SESSIONS.rows);
    assert.equal(many.more, true);
});

test('the largest list there may be is one the dashboard takes', () => {
    const { posted, say } = asked();
    const full = Array.from({ length: 64 }, (_, i) => row({ terminal: T(i % 32 + 10), title: '"'.repeat(120), folder: '\\'.repeat(340) }));
    assert.ok(enc(line(full)).length <= SESSIONS.line);
    say(line(full));
    assert.equal(posted[0].sessions.length, 64);
});

test('no list is told as that, before the first and after any, and only that machine is not asked again on this connection', () => {
    for (const before of ['', line([row()])]) {
        const { posted, say, s, swsp, timers } = asked();
        if (before !== '') say(before);
        const id = s.s.id;
        s.onReset(id, 'not_found');
        assert.deepEqual(posted.at(-1), { v: 1, t: 'sessions', s: 'cannot' });
        assert.equal(s.owns(id), false);
        assert.equal(timers.size, 0);
        assert.equal(swsp.opened.length, 1);
        s.want(true);
        assert.equal(swsp.opened.length, 1);
        // The next connection may be to an engine that has it.
        s.disconnect();
        s.connect(swsp);
        assert.equal(swsp.opened.length, 2);
    }
});

test('a list still waiting to be told is dropped with its stream, so it never follows what ended it', () => {
    const { posted, say, s, tick } = asked();
    say(line([row()]));
    say(line([row({ since: 6 })]));
    s.onReset(s.s.id, 'not_found');
    tick(10_000);
    assert.deepEqual(posted.map((m) => m.s), ['list', 'cannot']);
});

test('the end of the terminal it was asked through is told as that, and never as a list of none', () => {
    const { posted, frame, swsp } = asked();
    frame(new Uint8Array(0), FLAG_FIN);
    assert.deepEqual(posted, [{ v: 1, t: 'sessions', s: 'ended' }]);
    assert.equal(swsp.opened.length, 1);
});

test('a busy engine is asked again, later and later', () => {
    const { s, tick, swsp, posted } = asked();
    const waits = [];
    for (let i = 0; i < 8; i++) {
        s.onReset(s.s.id, 'unavailable');
        const n = swsp.opened.length;
        let ms = 0;
        while (swsp.opened.length === n) { tick(500); ms += 500; }
        waits.push(ms);
    }
    assert.deepEqual(waits, [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
    assert.deepEqual(posted, []);
});

// Planted: an engine that sends what is no list, or a line without end.
test('what is no list ends the stream, and what came of it is not told', () => {
    for (const text of ['not json\n', '[]\n', '{"sessions":[]}\n', '{"sessions":{},"more":false}\n', '{"sessions":[],"more":1}\n', 'x'.repeat(SESSIONS.line + 1), `${' '.repeat(SESSIONS.line)}${line([row()])}`]) {
        const { posted, say, swsp, s } = asked();
        say(text);
        assert.deepEqual(posted, [{ v: 1, t: 'sessions', s: 'cannot' }], text.slice(0, 20));
        assert.deepEqual(swsp.resets.map((r) => r.code), ['cancelled']);
        assert.equal(s.s, null);
    }
});

test('a connection that is gone takes the stream and its waiting words along', () => {
    const { s, say, tick, posted, swsp } = asked();
    say(line([row()]));
    say(line([row({ since: 6 })]));
    s.disconnect();
    tick(10_000);
    assert.equal(posted.length, 1);
    s.connect(swsp);
    assert.equal(swsp.opened.length, 2);
});

test('another stream\'s frames and resets are not taken', () => {
    const { s, posted } = asked();
    s.onFrame({ streamId: 99, flags: FLAG_DAT, payload: enc(line([row()])).buffer });
    s.onReset(99, 'not_found');
    assert.deepEqual(posted, []);
    assert.equal(s.owns(1), true);
});

// Only a machine's own agents that this page knows how to start: any other name goes no further.
test('the agents set up on the machine are told by the names the page has', () => {
    const of = (agents) => sessionList(JSON.stringify({ sessions: [], more: false, agents }));
    for (const agents of [undefined, null, 'opencode', {}, [], ['pi'], ['bash', 7, null, 'OpenCode']]) {
        assert.deepEqual(of(agents), { sessions: [], more: false }, JSON.stringify(agents));
    }
    assert.deepEqual(of(['opencode', 'pi', 'claude-code', 'opencode']).agents, ['claude-code', 'opencode']);
    const x = asked();
    x.say(`${JSON.stringify({ sessions: [], more: false, agents: ['opencode', 'pi'] })}\n`);
    assert.deepEqual(x.posted, [{ v: 1, t: 'sessions', s: 'list', sessions: [], more: false, agents: ['opencode'] }]);
});

const every = () => {
    const x = setup();
    x.s.want(true, 'every');
    x.s.connect(x.swsp);
    return x;
};
const K = (n) => String(n).padStart(16, '0');
const pane = (n, over = {}) => row({ session: K(n), terminals: [T(1), T(2)], ...over });

test('every pane: asked for by its word, and the sessions of one terminal are all told', () => {
    const { swsp, say, posted } = every();
    assert.deepEqual(swsp.opened[0].syn, { type: 'sessions', resource: T(0), v: 1, panes: 'every' });
    say(line([pane(1), pane(2)]));
    assert.deepEqual(posted, [{ v: 1, t: 'sessions', s: 'list', sessions: [pane(1), pane(2)], more: false }]);
});

test('every pane: a row whose key or terminals are not as they should be is left out alone', () => {
    const odd = [pane(1, { session: 'w1:p2' }), pane(1, { session: 7 }), row({ session: K(1) }), row({ terminals: [T(1)] }), pane(1, { terminals: [] }),
        pane(1, { terminals: [T(2), T(1)] }), pane(1, { terminals: [T(1), 'app_x'] }), pane(1, { terminals: Array(9).fill(T(1)) })];
    assert.deepEqual(sessionList(line([...odd, pane(2), row()]), true).sessions, [pane(2), row()]);
    // Never asked for, no key goes on.
    assert.deepEqual(sessionList(line([pane(1)])).sessions, [row()]);
});

test('every pane: an engine that does not know it is asked once more without, and each new one anew', () => {
    const { s, swsp, posted, say } = every();
    const plain = { type: 'sessions', resource: T(0), v: 1 };
    s.onReset(1, 'invalid_argument');
    assert.deepEqual(swsp.opened[1].syn, plain);
    say(line([row()]));
    assert.equal(posted[0].sessions.length, 1);
    s.onReset(2, 'invalid_argument');
    assert.deepEqual([swsp.opened.length, posted.at(-1)], [2, { v: 1, t: 'sessions', s: 'cannot' }]);
    const next = new FakeChannel();
    s.connect(next);
    assert.equal(next.opened[0].syn.panes, 'every');
    s.onReset(1, 'not_found');
    assert.equal(next.opened.length, 1, 'an engine that refuses the list was asked again');
});

test('the choice changed while the list is told: the stream is opened anew', () => {
    const { s, swsp } = every();
    s.want(true, 'every');
    assert.equal(swsp.opened.length, 1);
    s.want(true, 'focused');
    assert.deepEqual([swsp.resets, 'panes' in swsp.opened[1].syn], [[{ id: 1, code: 'cancelled' }], false]);
});
