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

// The history view's pure parts (term.js): tag 6 against the shared
// vectors, the SGR-only reading of a page, its CSS, wide characters, and
// the keys typed while the view has the focus.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
    HISTORY, PALETTE, PLAIN, applySgr, historyAnswer, historyLines, historyRequest, sgrStyle, synHistory,
    viewKeyBytes, wideChar,
} from '../term.js';

const ROOT = new URL('../../../../', import.meta.url);
const vectors = JSON.parse(readFileSync(new URL('protocol/vectors/wire/terminal-history.json', ROOT), 'utf8'));
const bytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
const text = (s) => new TextEncoder().encode(s);

test('tag 6 requests: the frame encodes each valid vector byte for byte', () => {
    let n = 0;
    for (const c of vectors.requests) {
        if (!c.ok) continue;
        n++;
        assert.deepEqual([...historyRequest(c.op, c.snap ?? 0, c.from ?? 0, c.lines ?? 0)], [...bytes(c.hex)], c.id);
    }
    assert.ok(n >= 4);
});

test('tag 6 answers: the frame accepts exactly the valid vectors, with their fields', () => {
    assert.ok(vectors.answers.length >= 10);
    for (const c of vectors.answers) {
        const a = historyAnswer(bytes(c.hex));
        assert.equal(a !== null, c.ok, c.id);
        if (a === null) continue;
        assert.deepEqual(
            { op: a.op, snap: a.snap, total: a.total, from: a.from, count: a.count, flags: a.flags, text: new TextDecoder().decode(a.text) },
            { op: c.op, snap: c.snap ?? 0, total: c.total ?? 0, from: c.from ?? 0, count: c.count ?? 0, flags: c.flags ?? 0, text: c.text ?? '' },
            c.id,
        );
    }
});

test('the SYN reply says history only with scroll', () => {
    assert.equal(synHistory(text('{"scroll":true,"history":true}')), true);
    assert.equal(synHistory(text('{"scroll":true}')), false);
    assert.equal(synHistory(text('{"history":true}')), false);
    assert.equal(synHistory(text('')), false);
    assert.equal(synHistory(text('{"scroll":true,"history":1}')), false);
});

test('SGR: attributes, the 16 colours, 256 and true colour, both spellings, and their ends', () => {
    let st = applySgr(PLAIN, '1;3;4;31;42');
    assert.deepEqual({ ...st }, { b: true, i: true, u: true, fg: 1, bg: 2 });
    st = applySgr(st, '22;23;24;39;49');
    assert.deepEqual({ ...st }, {});
    assert.deepEqual({ ...applySgr(PLAIN, '38;5;208;48;2;1;2;255') }, { fg: 208, bg: '#0102ff' });
    assert.deepEqual({ ...applySgr(PLAIN, '38:5:208;48:2::1:2:255;58:5:9;4') }, { fg: 208, bg: '#0102ff', ul: 9, u: true });
    assert.deepEqual({ ...applySgr(PLAIN, '38:2:1:2:3') }, { fg: '#010203' });
    assert.deepEqual({ ...applySgr(PLAIN, '91;101;7;8;9;53;2') }, { fg: 9, bg: 9, r: true, h: true, s: true, o: true, d: true });
    assert.deepEqual({ ...applySgr(applySgr(PLAIN, '1;31'), '') }, {});
    assert.deepEqual({ ...applySgr(PLAIN, '38;5') }, {}); // cut short: nothing read past it
    assert.ok(Object.isFrozen(st));
});

test('[secure] a page is text and SGR only: every other escape and control character is dropped', () => {
    const page = 'a\x1b]52;c;U0VDUkVU\x07b\x1b]0;TITLE\x1b\\c\x1b]8;;https://evil.example/\x07d\x1b]8;;\x07'
        + '\x1b[2J\x1b[Hx\x1bPq#0;1;1\x1b\\y\x1b7z\x07\x08\x0e\x9b2Jw\n'
        + 'cut \x1b]52;c;QUJD\nnext\x1b[\n';
    const lines = historyLines(page);
    const plain = lines.map((runs) => runs.map((r) => r.text).join(''));
    assert.deepEqual(plain, ['abcdxyz2Jw', 'cut', 'next']);
    for (const runs of lines) for (const r of runs) assert.deepEqual({ ...r.sgr }, {});
});

test('[secure] a page holds no bidi control or direction mark: it reads in the order xterm shows it', () => {
    const lines = historyLines('cp invoice\u202efdp.exe x\n\u2066a\u2067b\u2068c\u2069\u202a\u202b\u202c\u202d\u200e\u200f\u061c\u200bd\n');
    assert.deepEqual(lines.map((runs) => runs.map((r) => r.text).join('')), ['cp invoicefdp.exe x', 'abcd']);
    // ZWNJ and ZWJ stay (an emoji sequence, a Persian word).
    const keep = '\u{1f469}\u200d\u{1f4bb} \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645';
    assert.equal(historyLines(keep + '\n')[0][0].text, keep);
});

test('a page: runs by rendition, carried across lines, trailing blank cells trimmed', () => {
    const lines = historyLines('\x1b[0;1;31mred\x1b[0m plain   \n\x1b[44m  \x1b[0m\nstill\x1b[32m green\n  \x1b[33m   \n');
    assert.deepEqual(lines.map((l) => l.map((r) => [r.text, { ...r.sgr }])), [
        [['red', { b: true, fg: 1 }], [' plain', {}]],
        [['  ', { bg: 4 }]],
        [['still', {}], [' green', { fg: 2 }]],
        [],
    ]);
    assert.deepEqual(historyLines('a\n\nb\n').map((l) => l.length), [1, 0, 1]);
    assert.deepEqual(historyLines(''), []);
});

test('CSS for a rendition, as xterm draws it', () => {
    assert.deepEqual(sgrStyle(PLAIN), {});
    assert.deepEqual(sgrStyle({ fg: 1, b: true }), { color: PALETTE[9], fontWeight: 'bold' });
    assert.deepEqual(sgrStyle({ fg: 196, bg: '#010203' }), { color: '#ff0000', backgroundColor: '#010203' });
    assert.deepEqual(sgrStyle({ r: true }), { color: '#000000', backgroundColor: '#ffffff' });
    assert.deepEqual(sgrStyle({ h: true, fg: 2 }), { color: 'transparent' });
    assert.deepEqual(sgrStyle({ u: true, s: true, ul: 4, i: true, d: true }),
        { fontStyle: 'italic', opacity: '0.5', textDecorationLine: 'underline line-through', textDecorationColor: PALETTE[4] });
    assert.equal(PALETTE.length, 256);
    assert.equal(PALETTE[16], '#000000');
    assert.equal(PALETTE[231], '#ffffff');
    assert.equal(PALETTE[232], '#080808');
});

test('wide characters', () => {
    for (const c of ['中', '한', 'あ', 'Ａ', '😀', '🤖']) assert.equal(wideChar(c.codePointAt(0)), true, c);
    for (const c of ['a', 'é', '─', 'λ', ' ']) assert.equal(wideChar(c.codePointAt(0)), false, c);
});

test('keys typed in the view go to the shell as xterm would send them', () => {
    const k = (key, mods = {}) => ({ key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: false, ...mods });
    assert.equal(viewKeyBytes(k('a'), false), 'a');
    assert.equal(viewKeyBytes(k('A', { shiftKey: true }), false), 'A');
    assert.equal(viewKeyBytes(k('é'), false), 'é');
    assert.equal(viewKeyBytes(k('😀'), false), '😀');
    assert.equal(viewKeyBytes(k('x', { altKey: true }), false), '\x1bx');
    assert.equal(viewKeyBytes(k('c', { ctrlKey: true }), false), '\x03');
    assert.equal(viewKeyBytes(k('D', { ctrlKey: true }), false), '\x04');
    assert.equal(viewKeyBytes(k('[', { ctrlKey: true }), false), '\x1b');
    assert.equal(viewKeyBytes(k('Enter'), false), '\r');
    assert.equal(viewKeyBytes(k('Enter', { shiftKey: true }), false), '\x1b\r');
    assert.equal(viewKeyBytes(k('Backspace'), false), '\x7f');
    assert.equal(viewKeyBytes(k('Tab', { shiftKey: true }), false), '\x1b[Z');
    assert.equal(viewKeyBytes(k('ArrowUp'), false), '\x1b[A');
    assert.equal(viewKeyBytes(k('ArrowUp'), true), '\x1bOA');
    assert.equal(viewKeyBytes(k('PageDown'), false), '\x1b[6~');
    assert.equal(viewKeyBytes(k('v', { metaKey: true }), false), null);
    // The paste keys are the browser's (a paste event, cleanPaste): Ctrl+V
    // off a Mac (on a Mac it is ^V), Shift+Insert.
    assert.equal(viewKeyBytes(k('v', { ctrlKey: true, keyCode: 86 }), false), null);
    assert.equal(viewKeyBytes(k('v', { ctrlKey: true, keyCode: 86 }), false, true), '\x16');
    assert.equal(viewKeyBytes(k('Insert', { shiftKey: true }), false), null);
    assert.equal(viewKeyBytes(k('Insert'), false), '\x1b[2~');
    assert.equal(viewKeyBytes(k('F5'), false), null);
    assert.equal(viewKeyBytes(k('a', { isComposing: true }), false), null);
});

test('HISTORY agrees with the engine', () => {
    assert.equal(historyRequest(HISTORY.open, 0, 0, 1).length, 12);
    assert.equal(HISTORY.maxAnswer, 32768);
});
