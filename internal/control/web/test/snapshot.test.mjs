// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import {
    NOTICE, ParseWatch, SNAPSHOT, SNAPSHOT_RESET, dragRoute, noticeMessage, noticeName, noticeText, snapshotMessage,
    snapshotSends, snapshotStep, synSnapshot, viewSends,
} from '../term.js';

const ROOT = new URL('../../../../', import.meta.url);
const vectors = (name) => JSON.parse(readFileSync(new URL(`protocol/vectors/wire/${name}.json`, ROOT), 'utf8'));
const bytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
const text = (s) => new TextEncoder().encode(s);
const dat = (...parts) => {
    const all = parts.map((p) => (typeof p === 'string' ? text(p) : Uint8Array.of(p)));
    const out = new Uint8Array(all.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of all) {
        out.set(p, at);
        at += p.byteLength;
    }
    return out;
};

// The page's own build of xterm.js: with no element to open in, it parses and answers as it does there.
const require = createRequire(import.meta.url);
const XTERM = new URL('../vendor/xterm-6.0.0/lib/xterm.js', import.meta.url).pathname;
const { Terminal } = require(XTERM);
const write = (term, data) => new Promise((done) => term.write(data, done));

test('synSnapshot: a snapshot stream only when the reply says so, whatever else it says', () => {
    assert.equal(synSnapshot(text('{"snapshot":true}')), true);
    assert.equal(synSnapshot(text('{"snapshot":true,"copy":true,"cols":80,"rows":24}')), true);
    // What released engines reply: the tmux path.
    for (const old of ['', '{}', '{"scroll":true,"history":true,"copy":true}', '{"history":true,"copy":true,"cols":100,"rows":30}',
        '{"snapshot":false}', '{"snapshot":1}', '{"snapshot":"true"}', 'null', '[true]', '{"snapshot":true']) {
        assert.equal(synSnapshot(text(old)), false, old);
    }
});

test('a snapshot stream sends what is typed and its size, never a scroll or a history request; a view nothing', () => {
    for (let tag = 0; tag < 256; tag++) {
        assert.equal(snapshotSends(tag), tag === 0 || tag === 4, String(tag));
        assert.equal(viewSends(tag) && snapshotSends(tag), false, String(tag));
    }
});

test('a snapshot stream has no screen of tmux\'s: a drag is never routed to it', () => {
    for (const mode of ['none', 'x10', 'vt200', 'drag', 'any']) {
        for (const buffer of ['normal', 'alternate']) assert.equal(dragRoute(mode, buffer, true), 'wheel', `${mode} ${buffer}`);
    }
    assert.equal(dragRoute('none', 'alternate', false), 'tmux');
});

test('tag 8: the frame accepts exactly the vectors marked ok, with their op and text', () => {
    const { cases } = vectors('terminal-snapshot');
    let ok = 0;
    for (const c of cases) {
        const m = snapshotMessage(bytes(c.hex));
        assert.equal(m !== null, c.ok, c.id);
        if (m === null) continue;
        ok++;
        assert.deepEqual({ op: m.op, text: new TextDecoder().decode(m.text) }, { op: c.op, text: c.text ?? '' }, c.id);
    }
    assert.ok(ok >= 4 && cases.length >= 8);
    assert.equal(SNAPSHOT.maxChunk, 32768);
});

test('snapshotStep: begin, chunks, end; output between them is dropped, and so is a piece with no begin', () => {
    const begin = Uint8Array.of(8, SNAPSHOT.begin);
    const chunk = dat(8, SNAPSHOT.chunk, 'row');
    const end = Uint8Array.of(8, SNAPSHOT.end);
    const output = dat(1, 'live');
    assert.equal(snapshotStep(false, begin), 'begin');
    assert.equal(snapshotStep(true, chunk), 'chunk');
    assert.equal(snapshotStep(true, end), 'end');
    assert.equal(snapshotStep(false, output), 'output');
    assert.equal(snapshotStep(false, dat(2, 'err')), 'output');
    // A second begin starts over: what came before it is not mixed with what follows.
    assert.equal(snapshotStep(true, begin), 'begin');
    assert.equal(snapshotStep(true, output), 'drop');
    assert.equal(snapshotStep(false, chunk), 'drop');
    assert.equal(snapshotStep(false, end), 'drop');
    for (const open of [false, true]) {
        assert.equal(snapshotStep(open, Uint8Array.of(8, 4, 0x61)), 'drop');
        assert.equal(snapshotStep(open, Uint8Array.of(8, SNAPSHOT.begin, 0x61)), 'drop');
        assert.equal(snapshotStep(open, Uint8Array.of(8)), 'drop');
        assert.equal(snapshotStep(open, Uint8Array.of(1)), 'drop');
        assert.equal(snapshotStep(open, new Uint8Array(0)), 'drop');
        assert.equal(snapshotStep(open, Uint8Array.of(7, 80, 0, 24, 0)), 'other');
        assert.equal(snapshotStep(open, Uint8Array.of(9, 1, 6, 0)), 'other');
        // tmux's tags mean nothing here.
        assert.equal(snapshotStep(open, new Uint8Array(17).fill(0).map((_, i) => (i === 0 ? 6 : 0))), 'other');
    }
});

// Every query the pinned xterm.js answers with no element: each of these makes it type.
const QUERIES = [
    ['DA1', '\x1b[c'], ['DA2', '\x1b[>c'], ['DSR', '\x1b[5n'], ['CPR', '\x1b[6n'], ['DECXCPR', '\x1b[?6n'],
    ['DECRQM private', '\x1b[?2026$p'], ['DECRQM ANSI', '\x1b[4$p'], ['DECRQSS SGR', '\x1bP$qm\x1b\\'],
    ['DECRQSS unknown', '\x1bP$qEVIL\x1b\\'],
];

test('the parse watch: an answer xterm.js gives to a query in the output comes while the parser runs, typing does not', async () => {
    // term.js relies on the vendored build calling its parser by this field.
    assert.ok(readFileSync(XTERM, 'utf8').includes('this._inputHandler.parse(e,t)'));
    const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    const watch = new ParseWatch(term);
    assert.equal(watch.ok, true);
    const typed = [];
    const answers = [];
    term.onData((d) => (watch.parsing ? answers : typed).push(d));
    for (const [name, query] of QUERIES) {
        const before = answers.length;
        await write(term, `text ${query} more`);
        assert.equal(answers.length, before + 1, `${name}: xterm.js answers it`);
    }
    // In a snapshot's reset too, and cut across writes.
    await write(term, `${SNAPSHOT_RESET}\x1b[`);
    await write(term, 'c');
    assert.equal(answers.length, QUERIES.length + 1);
    assert.deepEqual(typed, [], 'an answer was taken for typing');
    assert.equal(watch.parsing, false);
    term.input('ls\r');
    term.input('\x1b[A');
    assert.deepEqual(typed, ['ls\r', '\x1b[A']);
    term.dispose();
});

test('the parse watch: without the parser there is nothing to tell an answer by, and it says so', () => {
    for (const none of [null, {}, { _core: {} }, { _core: { _inputHandler: {} } }]) {
        const w = new ParseWatch(none);
        assert.equal(w.ok, false);
        assert.equal(w.parsing, false);
    }
});

test('a snapshot\'s reset: an open sequence ended, the screens and scrollback emptied, the cursor shown', async () => {
    const term = new Terminal({ cols: 20, rows: 5, scrollback: 100, allowProposedApi: true });
    let title = null;
    term.onTitleChange((t) => { title = t; });
    for (let i = 0; i < 30; i++) await write(term, `old ${i}\r\n`);
    // Cut inside a title, on the alternate screen, the cursor hidden.
    await write(term, '\x1b[?1049h\x1b[?25l\x1b[?1hALT\x1b]2;half a ti');
    await write(term, SNAPSHOT_RESET);
    await write(term, 'new');
    assert.equal(term.buffer.active.type, 'normal');
    assert.equal(term.buffer.normal.length, 5);
    assert.equal(term.buffer.normal.getLine(0).translateToString(true), 'new');
    assert.equal(term.modes.applicationCursorKeysMode, false);
    assert.equal(term._core.coreService.isCursorHidden, false);
    assert.equal(title, null, 'the cut title was set');
    term.dispose();
});

test('tag 9: the frame accepts exactly the vectors marked ok, with their items', () => {
    const { cases } = vectors('terminal-notice');
    let ok = 0;
    for (const c of cases) {
        const items = noticeMessage(bytes(c.hex));
        assert.equal(items !== null, c.ok, c.id);
        if (items === null) continue;
        ok++;
        assert.deepEqual(items, c.items, c.id);
        assert.equal(typeof noticeText(items), 'string');
    }
    assert.ok(ok >= 8 && cases.length >= 16);
    assert.equal(NOTICE.maxItems, 8);
    assert.equal(NOTICE.maxName, 160);
});

test('noticeText: the frame\'s own words around a name or a count', () => {
    const one = (kind, name) => noticeText([{ kind, name }]);
    assert.equal(one(1, 'Ada Lovelace'), '"Ada Lovelace" joined (can type)');
    assert.equal(one(2, 'Ada'), '"Ada" joined (viewing)');
    assert.equal(one(3, 'Ada'), '"Ada" now viewing');
    assert.equal(one(4, 'Ada'), '"Ada" left');
    assert.equal(one(5, 'Ada'), '"Ada" left (could type)');
    assert.equal(noticeText([{ kind: 6 }]), 'Program copy is paused while someone else can type here');
    assert.equal(noticeText([{ kind: 7, count: 3 }]), '3 more left');
    assert.equal(noticeText([{ kind: 8, count: 2 }]), '2 more viewing');
    assert.equal(
        noticeText([{ kind: 1, name: 'Ada' }, { kind: 4, name: 'Grace Hopper' }, { kind: 6 }, { kind: 8, count: 2 }]),
        '"Ada" joined (can type), "Grace Hopper" left, program copy is paused while someone else can type here, 2 more viewing',
    );
});

test('noticeName: a name is shown as a name and nothing else', () => {
    assert.equal(noticeName('Ada Lovelace'), '"Ada Lovelace"');
    assert.equal(noticeName('山田 太郎'), '"山田 太郎"');
    assert.equal(noticeName("Zoë O'Neil-Smith (ops)"), '"Zoë O\'Neil-Smith (ops)"');
    // No quote of its own, so it never closes the pair and starts a notice of its own.
    assert.equal(noticeName('Ada" left, "Grace'), '"Ada left, Grace"');
    assert.equal(noticeName('Ada” left, “Grace„«»＂'), '"Ada left, Grace"');
    // No markup characters, controls, escapes, or characters that reorder or hide text.
    assert.equal(noticeName('<img src=x onerror=alert(1)>'), '"img srcx onerroralert(1)"');
    assert.equal(noticeName('a\x1b[31mb\u009b2Jc'), '"a31mb2Jc"');
    assert.equal(noticeName('Lem‮: nigol⁦ ​­﻿x'), '"Lem: nigol x"');
    assert.equal(noticeName('  Ada \t\n  L  '), '"Ada L"');
    // Nothing to read: no name.
    for (const blank of ['', '   ', '...', 'ㅤㅤ', 'ᅟᅠﾠ', '​‍', '🙂🙂', '"""', '---']) {
        assert.equal(noticeName(blank), 'Someone', JSON.stringify(blank));
    }
    // 40 characters, counted as characters.
    assert.equal(noticeName('x'.repeat(41)), `"${'x'.repeat(40)}…"`);
    assert.equal(noticeName('x'.repeat(40)), `"${'x'.repeat(40)}"`);
    assert.equal(noticeName('𝒳'.repeat(60)), `"${'𝒳'.repeat(40)}…"`);
});
