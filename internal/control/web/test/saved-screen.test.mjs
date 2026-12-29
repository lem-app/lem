// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { decodeBase64Url, encodeBase64Url } from '../lem-protocol.js';
import { LastScreen, SCREEN, screenOf, screenText } from '../saved-screen.js';

const { Terminal } = createRequire(import.meta.url)(new URL('../vendor/xterm-6.0.0/lib/xterm.js', import.meta.url).pathname);
const write = (term, data) => new Promise((done) => term.write(data, done));
const grid = (cols = 20, rows = 5) => new Terminal({ cols, rows, allowProposedApi: true });
const lines = (term) => Array.from({ length: term.rows }, (_, y) => term.buffer.active.getLine(term.buffer.active.baseY + y).translateToString(true));
const key = (n = 7) => encodeBase64Url(new Uint8Array(32).fill(n));

function kept(screen = { x: 0, y: 0, rows: [['', 'hello']] }) {
    const s = { shown: [], posted: [], screen };
    s.last = new LastScreen({ take: () => s.screen, show: (screen, ms) => s.shown.push({ screen, ms }), hide: () => s.shown.push('hidden'), post: (m) => s.posted.push(m) });
    return s;
}
async function saved(screen) {
    const s = kept(screen);
    await s.last.given({ key: key() });
    await s.last.save();
    const [{ at, sealed }] = s.posted;
    return { at, sealed };
}
async function shownOf(given) {
    const s = kept();
    await s.last.given(given);
    return s.shown;
}

test('a screen is drawn back as it was: text, colours, wide characters and the cursor, and none of the scrollback', async () => {
    const term = grid();
    await write(term, 'gone 1\r\ngone 2\r\n\x1b[1;31mred\x1b[0m \x1b[38;5;200mx\x1b[48;2;1;2;3my\x1b[0m\r\n日本 e\u0301\r\n\x1b[7m inverse \x1b[0m\r\n\r\n$ ls\x1b[2D');
    const again = grid();
    await write(again, screenText(screenOf(term), again));
    assert.deepEqual(lines(again), lines(term));
    assert.deepEqual(screenOf(again), screenOf(term));
    assert.equal(JSON.stringify(screenOf(term)).includes('gone'), false);
});

test('concealed text is kept as spaces', async () => {
    const term = grid();
    await write(term, 'pw \x1b[8mhunter2\x1b[0m.');
    assert.equal(JSON.stringify(screenOf(term)).includes('hunter2'), false);
    assert.equal(lines(term)[0].length, 11);
});

test('on another size, the cursor\'s row is in sight and nothing wraps', async () => {
    const term = grid(20, 5);
    await write(term, '1\r\n2\r\n3\r\n4 is a long line\r\n$ ');
    const small = grid(6, 3);
    await write(small, screenText(screenOf(term), small));
    assert.deepEqual(lines(small).map((l) => l[0]), ['3', '4', '$']);
    assert.equal(small.buffer.active.cursorY, 2);
});

test('nothing a program wrote does anything as it is drawn back', async () => {
    const hostile = [
        '\x1b]0;title\x07', '\x1b]52;c;aGk=\x07', '\x1b]8;;https://evil.test\x07link\x1b]8;;\x07', '\x1b[?1000h\x1b[?1006h', '\x1b[?2004h', '\x1b[6n\x1b[c',
        '\x1bP$q q\x1b\\', '\x07', '\x1b[?1h', '\x1b[?1049h',
    ].join('');
    const term = grid(40, 5);
    await write(term, `${hostile}ok`);
    // And what no screen holds, should a record say so.
    const forged = { x: 0, y: 1, rows: [['31m\x1b]0;t\x07', 'a\x1b]52;c;aGk=\x07b\x9b6nc\x07'], screenOf(term).rows[0]] };
    const again = grid(40, 5);
    const said = [];
    again.onData((d) => said.push(d));
    again.onTitleChange((t) => said.push(t));
    again.onBell(() => said.push('bell'));
    for (const n of [0, 8, 52]) again.parser.registerOscHandler(n, (d) => said.push(d) > 0);
    const text = screenText(forged, again);
    await write(again, text);
    assert.deepEqual(said, []);
    assert.match(text, /^(?:\x1b\[(?:\?7[lh]|\d+;\d+H|[\d;]*m)|[^\x00-\x1f\x7f-\x9f])*$/);
    assert.equal(again.modes.mouseTrackingMode, 'none');
    assert.equal(again.modes.bracketedPasteMode, false);
    assert.equal(again.modes.applicationCursorKeysMode, false);
    assert.equal(again.modes.wraparoundMode, true);
    assert.equal(again.buffer.active.type, 'normal');
});

test('what is kept opens under its own key and time, as it was, and shows for what is left of the hour', async () => {
    const s = await saved();
    const [{ screen, ms }] = await shownOf({ key: key(), saved: s });
    assert.deepEqual(screen, { x: 0, y: 0, rows: [['', 'hello']] });
    assert.ok(ms > SCREEN.hold - 5000 && ms <= SCREEN.hold);
    assert.equal(Buffer.from(s.sealed, 'base64url').includes('hello'), false);
});

test('one byte altered, another key, another time, or an hour old: nothing is shown', async () => {
    const s = await saved();
    const b = decodeBase64Url(s.sealed);
    for (const i of [0, 12, b.length - 1]) {
        const bad = b.slice();
        bad[i] ^= 1;
        assert.deepEqual(await shownOf({ key: key(), saved: { ...s, sealed: encodeBase64Url(bad) } }), [], `byte ${i}`);
    }
    assert.deepEqual(await shownOf({ key: key(8), saved: s }), []);
    assert.deepEqual(await shownOf({ key: key(), saved: { ...s, at: s.at - 1 } }), []);
    assert.deepEqual(await shownOf({ key: key(), saved: { ...s, at: s.at + 60_000 } }), []);
    const { now } = Date;
    try {
        Date.now = () => s.at + SCREEN.hold - 1;
        assert.equal((await shownOf({ key: key(), saved: s })).length, 1);
        Date.now = () => s.at + SCREEN.hold;
        assert.deepEqual(await shownOf({ key: key(), saved: s }), []);
    } finally {
        Date.now = now;
    }
});

test('each is sealed under an IV of its own, drawn at random', async () => {
    const s = kept();
    await s.last.given({ key: key() });
    for (let i = 0; i < 8; i++) await s.last.save();
    assert.equal(new Set(s.posted.map(({ sealed }) => encodeBase64Url(decodeBase64Url(sealed).subarray(0, 12)))).size, 8);
});

test('one sealed at a time still to come is not shown', async () => {
    const { now } = Date;
    let s;
    try {
        Date.now = () => now() + 60_000;
        s = await saved();
    } finally {
        Date.now = now;
    }
    assert.deepEqual(await shownOf({ key: key(), saved: s }), []);
});

test('nothing can read the key off the frame', async (t) => {
    const imported = t.mock.method(crypto.subtle, 'importKey');
    await kept().last.given({ key: key() });
    const keys = await Promise.all(imported.mock.calls.map((c) => c.result));
    assert.deepEqual(keys.map((k) => k.extractable), [false]);
});

test('no longer let: the one shown goes, one still being opened is never shown, and nothing more is sealed', async () => {
    const record = await saved();
    const s = kept();
    await s.last.given({ key: key(), saved: record });
    s.last.off();
    assert.deepEqual([s.shown.length, s.shown[1]], [2, 'hidden']);
    const opening = s.last.given({ key: key(), saved: record });
    s.last.off();
    await opening;
    await s.last.save();
    assert.deepEqual(s.shown.slice(2), ['hidden']);
    assert.deepEqual(s.posted, []);
});

test('no key given, nothing is taken, sealed or posted', async () => {
    const s = kept();
    s.last.output();
    await s.last.save();
    s.last.ended();
    assert.deepEqual(s.posted, []);
    assert.equal(s.last.timer, 0);
});

test('taken after output has settled, and not often', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    const pass = async (ms, posts) => {
        clock += ms;
        t.mock.timers.tick(ms);
        while (s.posted.length < posts) await new Promise(setImmediate);
        assert.equal(s.posted.length, posts);
    };
    const s = kept();
    await s.last.given({ key: key() });
    s.last.output();
    await pass(SCREEN.settle - 1, 0);
    s.last.output();
    await pass(1, 1);
    s.last.output();
    await pass(SCREEN.every - 1, 1);
    await pass(1, 2);
});

test('one that is too large for its message, and the end of the session, each leave none', async () => {
    const s = kept({ x: 0, y: 0, rows: [['', 'x'.repeat(SCREEN.max)]] });
    await s.last.given({ key: key() });
    await s.last.save();
    s.screen = { x: 0, y: 0, rows: [] };
    const late = s.last.save();
    s.last.ended();
    await late;
    assert.deepEqual(s.posted.map(({ t, sealed }) => [t, sealed]), [['screen_keep', undefined], ['screen_keep', undefined]]);
});
