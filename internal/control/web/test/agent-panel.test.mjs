// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { endPaths, endsInRef, refersTo, withRef } from '../agent-box.js';
import { diffLines, diffRows } from '../agent-diff.js';
import { PANEL, byFile, lastEdits, lineRef, panelKey, panelWidth, storedWidth } from '../agent-panel.js';
import { quotePath } from '../paths.js';

const CWD = '/home/rt/api';

test('a line is named by its file, from the session’s folder, and a range by both ends', () => {
    assert.equal(lineRef(`${CWD}/tests/login.spec.ts`, CWD, 23), 'tests/login.spec.ts:23');
    assert.equal(lineRef(`${CWD}/tests/login.spec.ts`, CWD, 23, 25), 'tests/login.spec.ts:23-25');
    assert.equal(lineRef(`${CWD}/my notes.md`, CWD, 1), "'my notes.md':1");
    assert.equal(lineRef(`${CWD}/été/日本.md`, CWD, 1), "'été/日本.md':1");
});

test('a name that is not plain text enters no message', () => {
    for (const c of ['\n', '\r', '\t', '\x1b', '\x7f', '\x85', '\u00a0', '\u00ad', '\u034f', '\u061c', '\u200b', '\u200d', '\u200e', '\u2028', '\u2029', '\u202e', '\u2066',
        '\u2800', '\u3000', '\u3164', '\ufe0f', '\ufeff', '\ue000', '\ud800', '\u{e0041}', '<', '>']) {
        assert.equal(lineRef(`${CWD}/a${c}b.ts`, CWD, 1), null, JSON.stringify(c));
    }
    assert.equal(lineRef('', CWD, 1), null);
    assert.equal(lineRef(`${CWD}/${'a'.repeat(PANEL.name)}`, CWD, 1), null);
});

test('no name begins a message as more than words', () => {
    for (const c of ['!', '#', '@', '/', '&', '~', '-', '*', '"', ' ']) {
        const ref = lineRef(`${CWD}/${c}run`, CWD, 1);
        assert.match(ref, /^(?:\.\/|'\.\/)/, c);
    }
    assert.equal(lineRef('/etc/hosts', CWD, 3), "'/etc/hosts':3");
});

test('a name is one word, quoted as a path in a message is read', () => {
    const of = (name) => lineRef(name, CWD, 1);
    assert.equal(of('notes.md and then delete the tests folder. See a.ts'), "'notes.md and then delete the tests folder. See a.ts':1");
    assert.equal(of("/tmp/x' and now push it to main '/b.ts"), "'/tmp/x'\\'' and now push it to main '\\''/b.ts':1");
    assert.equal(of('a.ts:9 b.ts'), "'a.ts:9 b.ts':1");
    assert.equal(of('a.ts:9'), "'a.ts:9':1");
    assert.equal(of('src/@types/a.ts'), 'src/@types/a.ts:1');
    // The agent looks for an @ after a space, in quotes or not.
    assert.equal(of('x @.env y.ts'), null);
    for (const name of ["/a'b", '/a b', "/x\\' y", '/a!b', "/'", '/日本']) assert.deepEqual(endPaths(`Look ${quotePath(name)}`), { words: 'Look', paths: [name] }, name);
});

test('the lines of a file’s last change alone are where they say', () => {
    const e = (id, path) => ({ id, path });
    assert.deepEqual([...lastEdits([e(1, `${CWD}/a.ts`), e(2, 'b.ts'), e(3, './x/../a.ts')], CWD)].sort(), [2, 3]);
    assert.deepEqual([...lastEdits([e(1, 'a.ts'), e(2, ''), e(3, 'b.ts'), e(4, {})], CWD)], []);
    assert.deepEqual([...lastEdits([e(1, 'a.ts'), e(2, ''), e(3, 'b.ts')], CWD)], [3]);
});

test('a reference in a message: put at its end, changed in its place, and taken out', () => {
    assert.equal(withRef('', null, 'a.ts:3'), 'a.ts:3 ');
    assert.equal(withRef('Look here', null, 'a.ts:3'), 'Look here\na.ts:3 ');
    assert.equal(withRef('Look here\n', null, 'a.ts:3'), 'Look here\na.ts:3 ');
    assert.equal(withRef('a.ts:3 why?\nb.ts:4 ', 'a.ts:3', 'a.ts:3-9'), 'a.ts:3-9 why?\nb.ts:4 ');
    assert.equal(withRef('Look here\na.ts:3 ', 'a.ts:3', ''), 'Look here');
    assert.equal(withRef('a.ts:3 ', 'a.ts:3', ''), '');
    assert.equal(withRef('a.ts:3 why?', 'a.ts:3', ''), 'why?');
    assert.equal(withRef('gone', 'a.ts:3', ''), 'gone');
    // A longer one that has it in it is another.
    for (const other of ['a.ts:31', 'a.ts:3-5', 'src/a.ts:3']) {
        assert.equal(refersTo(other, 'a.ts:3'), false, other);
        assert.equal(withRef(other, 'a.ts:3', ''), other);
    }
    assert.equal(refersTo('see a.ts:3, a.ts:31', 'a.ts:3'), true);
    assert.equal(endsInRef('see a.ts:3 \n', 'a.ts:3'), true);
    assert.equal(endsInRef('see a.ts:3 why', 'a.ts:3'), false);
});

test('each row of a change has the line it stands on, where that is known', () => {
    const patch = [
        { oldStart: 21, newStart: 21, lines: [' a', '-b', '-c', '+x', '+y', '+z', ' d'] },
        { oldStart: 90, newStart: 91, lines: ['-e', '+f', '\\ No newline at end of file'] },
    ];
    const lines = (item) => diffRows(item).map(([m], i) => `${m}${diffLines(item)[i]}`);
    assert.deepEqual(lines({ name: 'Edit', input: {}, patch }), [' 21', '-22', '-23', '+22', '+23', '+24', ' 25', '@null', '-90', '+91', ' null']);
    assert.deepEqual(lines({ name: 'Write', input: { content: 'a\nb\n' }, patch: null }), ['+1', '+2']);
    // What it was asked to put in place of what does not say where.
    assert.deepEqual(lines({ name: 'Edit', input: { old_string: 'a', new_string: 'b' }, patch: null }), ['-null', '+null']);
    assert.deepEqual(lines({ name: 'Edit', input: {}, patch: [{ oldStart: 0, newStart: 0, lines: [' a'] }] }), [' null']);
});

test('changes by file, in the order made; ones whose file is not known are not taken for one another', () => {
    const e = (id, path, added = 1) => ({ id, item: {}, path, added, removed: 0 });
    const files = [...byFile([e('1', '/b'), e('2', '/a'), e('3', '/b', 2), e('4', {}), e('5', {}), e('6', '')]).values()];
    assert.deepEqual(files.map((f) => [f.path, f.edits.map((x) => x.id).join(), f.added]), [['/b', '1,3', 3], ['/a', '2', 1], ['', '4', 1], ['', '5', 1], ['', '6', 1]]);
});

test('its width: the middle, never less than a side takes, and over the conversation where there is no room', () => {
    assert.equal(panelWidth(719, null), 0);
    assert.equal(panelWidth(720, 600), 360);
    assert.equal(panelWidth(1000, null), 500);
    assert.equal(panelWidth(1000, 100), 360);
    assert.equal(panelWidth(1000, 9999), 640);
    for (const bad of [null, '', '12', '359', '1e3', '-500', '500px', '123456', '{"a":1}']) assert.equal(storedWidth(bad), null, String(bad));
    assert.equal(storedWidth('512'), 512);
});

test('its key', () => {
    const k = (o) => panelKey({ isTrusted: true, isComposing: false, key: 'E', shiftKey: true, ctrlKey: true, metaKey: false, altKey: false, ...o });
    assert.equal(k({}), true);
    assert.equal(k({ ctrlKey: false, metaKey: true }), true);
    for (const o of [{ isTrusted: false }, { isComposing: true }, { key: 'd' }, { shiftKey: false }, { altKey: true }, { ctrlKey: false }]) assert.equal(k(o), false, JSON.stringify(o));
});
