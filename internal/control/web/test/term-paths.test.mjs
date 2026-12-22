// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { FileReader, bareLocalLinks, pathLinks, readFailure, synRead } from '../term.js';
import { READ, TABLE, downloadName, parseTable, shownLines, viewOf } from '../viewer.js';
import { FLAG_FIN, FLAG_SYN } from '../connection.js';

const enc = (v) => new TextEncoder().encode(JSON.stringify(v));
const found = (text) => pathLinks(text).map((l) => [text.slice(l.start, l.end), l.path, l.line, l.col]);

test('paths as compilers, test runners and grep print them, with their line and column', () => {
    assert.deepEqual(found('src/app.ts:42:7 - error TS2322'), [['src/app.ts:42:7', 'src/app.ts', 42, 7]]);
    assert.deepEqual(found('./main.go:12:3: undefined: x'), [['./main.go:12:3', './main.go', 12, 3]]);
    assert.deepEqual(found('  --> src/lib.rs:4:5'), [['src/lib.rs:4:5', 'src/lib.rs', 4, 5]]);
    assert.deepEqual(found('main.go:12: something'), [['main.go:12', 'main.go', 12, 0]]);
    assert.deepEqual(found('see /etc/hosts and ~/notes/todo.md'), [['/etc/hosts', '/etc/hosts', 0, 0], ['~/notes/todo.md', '~/notes/todo.md', 0, 0]]);
    assert.deepEqual(found('wrote ../out/report.html.'), [['../out/report.html', '../out/report.html', 0, 0]]);
    assert.deepEqual(found('--out=/tmp/x.log'), [['/tmp/x.log', '/tmp/x.log', 0, 0]]);
    assert.deepEqual(found('café/naïve.txt'), [['café/naïve.txt', 'café/naïve.txt', 0, 0]]);
});

test('words, dates, URLs and host names are no paths', () => {
    for (const t of ['and/or', '12/18/2026', '24/7', 'TCP/IP', 'readme.md', 'v1.2.3', 'e.g.', 'x/y/z',
        'https://example.com/a/b.html', 'localhost:5173/admin', 'http://127.0.0.1:8080/x.js', 'user@host:/srv/a.txt', 'a\\b\\c.txt']) {
        assert.deepEqual(found(t), [], t);
    }
    // A localhost link stays a localhost link: the path finder takes nothing of it.
    const t = 'Local: localhost:5173/src/main.ts';
    assert.equal(bareLocalLinks(t).length, 1);
    assert.deepEqual(found(t), []);
});

test('the engine offers reads only beside files', () => {
    assert.equal(synRead(enc({ files: true, read: true })), true);
    assert.equal(synRead(enc({ read: true })), false);
    assert.equal(synRead(enc({ files: true })), false);
    assert.equal(synRead(new Uint8Array(0)), false);
});

test('text is shown as lines; other files say what they are', () => {
    const u = (s) => new TextEncoder().encode(s);
    assert.deepEqual(viewOf('/a/x.ts', 6, u('a\nb\r\n')), { kind: 'text', lines: ['a', 'b'], first: 1, total: 2 });
    assert.deepEqual(viewOf('/a/page.html', 12, u('<script>x')), { kind: 'text', lines: ['<script>x'], first: 1, total: 1 });
    assert.deepEqual(viewOf('/a/logo.svg', 5, u('<svg>')), { kind: 'text', lines: ['<svg>'], first: 1, total: 1 });
    assert.deepEqual(viewOf('/a/empty', 0, u('')), { kind: 'text', lines: [''], first: 1, total: 1 });
    assert.deepEqual(viewOf('/a/x.bin', 3, new Uint8Array([0x61, 0, 0x62])), { kind: 'binary', text: '3 bytes, binary' });
    assert.deepEqual(viewOf('/a/latin1.txt', 2, new Uint8Array([0xe9, 0x0a])), { kind: 'binary', text: '2 bytes, binary' });
    assert.deepEqual(viewOf('/a/shot.PNG', 2048, null), { kind: 'picture', text: '2 KB, picture' });
    assert.deepEqual(viewOf('/a/big.log', 142 * 1024 * 1024, null), { kind: 'large', text: '142 MB, too large to show' });
});

test('nothing in a file reorders, hides or acts in what is shown', () => {
    assert.deepEqual(shownLines('if (a\u202e) {\u2066x\u2069}\x1b[31m\tok').lines, ['if (a\ufffd) {\ufffdx\ufffd}\ufffd[31m\tok']);
    assert.equal(downloadName('/home/u/a\u202egpj.exe'), 'agpj.exe');
    assert.equal(downloadName('/'), 'file');
});

test('the viewer makes no markup from text, loads only what judges and draws, and asks nobody for anything', () => {
    const code = readFileSync(new URL('../viewer.js', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacent|DOMParser|createContextualFragment|document\.write|srcset|\.href\b|window\.|location|fetch|WebSocket|XMLHttp|swsp/i);
    assert.deepEqual(code.match(/\b(?:import\s*\(?|from)\s*['"`][^'"`]*/g), ["import('./svg.js", "import('./markdown.js"]);
    // An address is only ever the picture's own bytes.
    assert.deepEqual(code.match(/\.src\s*=[^;]*/g), ['.src = url']);
    assert.deepEqual(code.match(/\burl = .*/g), ["url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml;charset=utf-8' }));"]);
});

test('what the user is told when a file cannot be read', () => {
    assert.equal(readFailure('permission_denied'), 'No permission to read this file');
    assert.equal(readFailure('not_found'), 'No such file');
    assert.equal(readFailure('unsupported'), 'Only a file can be shown');
    assert.equal(readFailure('whatever'), 'The file could not be read');
});

class FakeChannel {
    constructor() {
        this.next = 1;
        this.sent = [];
        this.resets = [];
        this.onSend = () => {};
    }
    newStreamId() { return this.next++; }
    openCredit() {}
    dropCredit() {}
    onArrived() {}
    send(id, flags, payload) {
        this.sent.push({ id, flags, payload });
        this.onSend(id, flags);
        return true;
    }
    resetStream(id, code) { this.resets.push({ id, code }); }
}

test('a read opens its own stream and gathers the bytes the engine said it would send', async () => {
    const ch = new FakeChannel();
    const r = new FileReader({ resource: () => 'trm_x' });
    const heads = [];
    ch.onSend = (id) => queueMicrotask(() => {
        r.onFrame({ streamId: id, flags: FLAG_SYN, payload: enc({ path: '/home/u/a.ts', home: '/home/u', size: 5, bytes: true }) });
        r.onFrame({ streamId: id, flags: 0, payload: new TextEncoder().encode('ab') });
        r.onFrame({ streamId: id, flags: 0, payload: new TextEncoder().encode('cde') });
        r.onFrame({ streamId: id, flags: FLAG_FIN, payload: new Uint8Array(0) });
    });
    const v = await r.read(ch, 'a.ts', { started: (h) => heads.push(h.path) }).done;
    assert.deepEqual(JSON.parse(ch.sent[0].payload), { type: 'read', resource: 'trm_x', path: 'a.ts' });
    assert.deepEqual(heads, ['/home/u/a.ts']);
    assert.equal(await v.body.text(), 'abcde');
    assert.equal(r.owns(1), false);

    // A download asks for the whole file.
    r.read(ch, '/x', { whole: true });
    assert.deepEqual(JSON.parse(ch.sent[1].payload), { type: 'read', resource: 'trm_x', path: '/x', whole: true });
});

test('more bytes than the engine said, or fewer, are no file', async () => {
    const ch = new FakeChannel();
    const r = new FileReader({ resource: () => 'trm_x' });
    ch.onSend = (id) => queueMicrotask(() => {
        r.onFrame({ streamId: id, flags: FLAG_SYN, payload: enc({ path: '/a', home: '/', size: 1, bytes: true }) });
        r.onFrame({ streamId: id, flags: 0, payload: new Uint8Array(2) });
    });
    await assert.rejects(r.read(ch, '/a').done, (e) => e.code === 'unavailable');
    assert.equal(ch.resets.length, 1);
    ch.onSend = (id) => queueMicrotask(() => {
        r.onFrame({ streamId: id, flags: FLAG_SYN, payload: enc({ path: '/a', home: '/', size: 3, bytes: true }) });
        r.onFrame({ streamId: id, flags: FLAG_FIN, payload: new Uint8Array(0) });
    });
    await assert.rejects(r.read(ch, '/a').done, (e) => e.code === 'unavailable');
});

test('a refused read says why; a cancelled one tells the engine', async () => {
    const ch = new FakeChannel();
    const r = new FileReader({ resource: () => 'trm_x' });
    ch.onSend = (id) => queueMicrotask(() => r.onReset(id, 'permission_denied'));
    await assert.rejects(r.read(ch, '/root/x').done, (e) => e.code === 'permission_denied');
    ch.onSend = () => {};
    const { id, done } = r.read(ch, '/big');
    r.cancel(id);
    await assert.rejects(done, (e) => e.code === 'cancelled');
    assert.deepEqual(ch.resets, [{ id, code: 'cancelled' }]);
    const other = r.read(ch, '/c');
    r.endAll();
    await assert.rejects(other.done, (e) => e.code === 'disconnected');
});

test('a file of 5 MB of newlines shows one window of lines, at once', () => {
    const text = '\n'.repeat(READ.viewMax);
    const t0 = performance.now();
    const v = shownLines(text);
    assert.ok(performance.now() - t0 < 1000, 'took too long');
    assert.equal(v.lines.length, READ.maxLines);
    assert.deepEqual([v.first, v.total], [1, READ.viewMax]);
    // A line far in: the window is around it.
    const far = shownLines(text, 3_000_000);
    assert.equal(far.first, 3_000_000 - READ.maxLines / 2);
    assert.equal(far.lines.length, READ.maxLines);
    // The last lines: the window ends at the file's end.
    const end = shownLines(text, READ.viewMax);
    assert.equal(end.first + end.lines.length - 1, READ.viewMax);
});

test('a line too long to draw is cut', () => {
    const [l] = shownLines('x'.repeat(READ.lineMax + 5)).lines;
    assert.equal(l.length, READ.lineMax + 1);
    assert.ok(l.endsWith('\u2026'));
});

test('a long read is kept in Blobs as it comes, not in pieces', async () => {
    const ch = new FakeChannel();
    const r = new FileReader({ resource: () => 'trm_x' });
    const piece = new Uint8Array(1 << 20).fill(1);
    const n = READ.fold / piece.byteLength + 3;
    let s = null;
    ch.onSend = (id) => queueMicrotask(() => {
        r.onFrame({ streamId: id, flags: FLAG_SYN, payload: enc({ path: '/a', home: '/', size: n * piece.byteLength, bytes: true }) });
        for (let i = 0; i < n; i++) r.onFrame({ streamId: id, flags: 0, payload: piece });
        s = { parts: r.streams.get(id).parts.length, blobs: r.streams.get(id).blobs.length };
        r.onFrame({ streamId: id, flags: FLAG_FIN, payload: new Uint8Array(0) });
    });
    const v = await r.read(ch, '/a', { whole: true }).done;
    assert.deepEqual(s, { parts: 3, blobs: 1 });
    assert.equal(v.body.size, n * piece.byteLength);
});

test('a CSV file is rows of text cells: quotes, doubled quotes, and new lines and commas inside them', () => {
    const rows = (text, tabs) => parseTable(text, tabs)?.rows;
    assert.deepEqual(rows('a,b\n1,2\n'), [['a', 'b'], ['1', '2']]);
    assert.deepEqual(rows('a,b\r\n1,\r\n'), [['a', 'b'], ['1', '']]);
    assert.deepEqual(rows('"x, y","say ""hi""","two\r\nlines"\r\n"",z,'), [['x, y', 'say "hi"', 'two\nlines'], ['', 'z', '']]);
    assert.deepEqual(rows('""""\n'), [['"']]);
    // A quote inside a bare cell is itself, and what follows a closing quote is kept.
    assert.deepEqual(rows('5" nail,"a"b\n'), [['5" nail', 'ab']]);
    // Rows of other lengths, and an empty line, are as the file has them.
    assert.deepEqual(rows('a,b,c\n1\n\n2,3'), [['a', 'b', 'c'], ['1'], [''], ['2', '3']]);
    assert.deepEqual(rows('a\tb,c\n', true), [['a', 'b,c']]);
    assert.deepEqual(rows('"a,b";c\n1,5;2\n'), [['a,b', 'c'], ['1,5', '2']]);
    assert.deepEqual(rows('a,b;c\n'), [['a', 'b;c']]);
});

test('an empty file, and a quote never closed, are no table', () => {
    assert.equal(parseTable(''), null);
    assert.equal(parseTable('a,b\n"1,2\n3,4\n'), null);
});

test('nothing in a cell reorders, hides or acts in what is shown', () => {
    assert.deepEqual(parseTable('a\u202eb,\x1b[31m\n').rows, [['a\ufffdb', '\ufffd[31m']]);
});

test('a table is bounded in rows, columns, cells and the length of a cell, whatever the file', () => {
    const long = parseTable('1,2\n'.repeat(TABLE.rows + 1));
    assert.deepEqual([long.rows.length, long.more, long.wide], [TABLE.rows, true, false]);
    const whole = parseTable('1,2\n'.repeat(TABLE.rows));
    assert.deepEqual([whole.rows.length, whole.more], [TABLE.rows, false]);
    const wide = parseTable(`${'x,'.repeat(TABLE.cols)}y\nz\n`);
    assert.deepEqual([wide.rows.map((r) => r.length), wide.more, wide.wide], [[TABLE.cols, 1], false, true]);
    const both = parseTable(`${'x,'.repeat(TABLE.cols - 1)}y\n`.repeat(TABLE.rows));
    assert.deepEqual([both.rows.length, both.more], [TABLE.cells / TABLE.cols, true]);
    for (const cell of ['x'.repeat(5000), `"${'x'.repeat(5000)}"`, `"${'""'.repeat(5000)}"`]) {
        const [[c, next]] = parseTable(`${cell},end\n`).rows;
        assert.equal(c.length, TABLE.cellMax + 1);
        assert.ok(c.endsWith('\u2026'));
        assert.equal(next, 'end');
    }
    // The largest files shown, at their worst for the parser.
    for (const text of [',', '\n', '"",', '"\n",', ';']) {
        const t0 = performance.now();
        parseTable(text.repeat(READ.viewMax / text.length));
        parseTable(`"${'""'.repeat(READ.viewMax / 2)}"`);
        assert.ok(performance.now() - t0 < 2000, `${JSON.stringify(text)} took too long`);
    }
});
