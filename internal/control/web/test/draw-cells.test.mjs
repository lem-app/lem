// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { RowView } from '../rows.js';
import { Cells, CLUSTER, F, resolveTheme } from '../draw-cells.js';
import { linkAt, lineAt, Selection, wordAt } from '../draw-text.js';
import { checkCells } from './draw-check.mjs';
import { frame, screen } from './rows-enc.mjs';

const ROOT = new URL('../../../../', import.meta.url);
const vectors = JSON.parse(readFileSync(new URL('protocol/vectors/rows-v1.json', ROOT), 'utf8'));
const hex = (s) => Uint8Array.from(Buffer.from(s, 'hex'));

function reader() {
    const v = new RowView(), c = new Cells();
    return {
        v, c, read: (f) => {
            v.apply(f);
            return c.update(v);
        },
    };
}

test('the cells hold what the decoder reads, cell by cell, through every vector', () => {
    for (const a of vectors.accepted) {
        const { v, c, read } = reader();
        a.frames.forEach((f, i) => {
            read(hex(f));
            assert.equal(checkCells(v, c), null, `${a.name}: frame ${i}`);
        });
    }
});

test('reverse video and a new theme rebuild every row with their colours', () => {
    for (const a of vectors.accepted) {
        const { v, c, read } = reader();
        for (const f of a.frames) read(hex(f));
        c.setTheme({ foreground: '#102030', background: '#fafafa', ansi: ['#010101'] });
        c.update(v, true);
        assert.equal(checkCells(v, c), null, a.name);
    }
});

test('a scroll is a move of the rows, found without reading them again', () => {
    const a = vectors.accepted.find((x) => x.name === 'scrolling moves rows');
    const { c, read } = reader();
    read(hex(a.frames[0]));
    const all = read(hex(a.frames[1]));
    assert.equal(all, false);
    // Rows 1 to 3 moved up one; row 3 was then sent.
    assert.deepEqual([...c.change], [2, 2, 2, 1]);
    assert.deepEqual([...c.src.subarray(0, 3)], [1, 2, 3]);
    assert.equal(c.rowText(3).trimEnd(), 'five');
    assert.equal(c.rowText(0).trimEnd(), 'two');
});

test('a theme resolves the palette: 16 colours, the cube and the greys', () => {
    const t = resolveTheme({ ansi: ['#123456'] });
    assert.equal(t.palette[0], 0x123456);
    assert.equal(t.palette[1], 0xcc0000);
    assert.equal(t.palette[16], 0);
    assert.equal(t.palette[24], 0x005f87);
    assert.equal(t.palette[231], 0xffffff);
    assert.equal(t.palette[232], 0x080808);
    assert.equal(t.palette[255], 0xeeeeee);
    assert.equal(resolveTheme({ background: 'red; x' }).bg, 0);
});

test('box drawing and blocks are drawn from shapes, and a joined mark makes a cluster', () => {
    const { c, read } = reader();
    read(screen(10, 2, ['┼█a', 'e\x03́\x01漢\x03̈']));
    assert.ok(c.flags[0] & F.custom);
    assert.ok(c.flags[1] & F.custom);
    assert.ok(!(c.flags[2] & F.custom));
    assert.equal(c.text(10), 'é');
    assert.ok(c.glyph[10] >= CLUSTER);
    assert.equal(c.text(11), '漢̈');
    assert.ok(c.flags[11] & F.wide);
    assert.ok(c.flags[12] & F.tail);
});

test('copying joins rows a line wrapped across, and trims the blanks of a line', () => {
    const { c, read } = reader();
    read(screen(5, 4, ['ab   ', 'hello', 'world', 'x'], { flags: [0, 1, 2, 0] }));
    const s = new Selection();
    s.set(0, 0, 4, 3);
    assert.equal(s.text(c), 'ab\nhelloworld\nx');
    assert.deepEqual(lineAt(c, 2), [1, 2]);
    s.set(2, 1, 1, 2);
    assert.equal(s.text(c), 'llowo');
});

test('a selection ends inside a wide character with the whole of it', () => {
    const { c, read } = reader();
    read(screen(6, 1, ['a\x01漢b']));
    const s = new Selection();
    s.set(2, 0, 0, 0);
    assert.deepEqual(s.range(c), [0, 3]);
    assert.equal(s.text(c), 'a漢');
});

test('a double click picks a word', () => {
    const { c, read } = reader();
    read(screen(30, 1, ['pick (here) and "there" now']));
    assert.deepEqual(wordAt(c, 7, 0), [6, 9]);
    assert.deepEqual(wordAt(c, 18, 0), [17, 21]);
    assert.deepEqual(wordAt(c, 4, 0), [4, 5]);
});

test('links: the one a program gave, and an address in the text, over a wrapped row', () => {
    const { c, read } = reader();
    read(frame({
        cols: 20, rows: 3, links: ['https://example.com/x'],
        lines: [
            { y: 0, runs: [{ text: 'see ' }, { link: 1, text: 'this' }, { text: ' then' }] },
            { y: 1, flags: 1, runs: [{ text: 'go https://lem.examp' }] },
            { y: 2, flags: 2, runs: [{ text: 'le/a?b=1, ok' }] },
        ],
    }));
    assert.deepEqual(linkAt(c, 5, 0), { uri: 'https://example.com/x', start: 4, end: 8 });
    assert.equal(linkAt(c, 1, 0), null);
    const l = linkAt(c, 3, 2);
    assert.equal(l.uri, 'https://lem.example/a?b=1');
    assert.deepEqual([l.start, l.end], [23, 48]);
    assert.equal(linkAt(c, 9, 2), null);
});

test('a selection goes with a scroll, stays over its rows written in place, and is gone when they move away', () => {
    const { c, read } = reader();
    read(screen(4, 4, ['aa', 'bb', 'cc', 'dd']));
    const s = new Selection();
    s.set(0, 2, 1, 2);
    read(frame({ key: false, seq: 2, base: 1, cols: 4, rows: 4, moves: [[1, 0, 3]], lines: [{ y: 3, runs: [{ text: 'ee' }] }] }));
    assert.equal(s.moved(c), true);
    assert.equal(s.text(c), 'cc');
    read(frame({ key: false, seq: 3, base: 2, cols: 4, rows: 4, lines: [{ y: 1, runs: [{ text: 'zz' }] }] }));
    assert.equal(s.moved(c), false);
    assert.equal(s.text(c), 'zz');
    read(frame({ key: false, seq: 4, base: 3, cols: 4, rows: 4, moves: [[2, 0, 2]], lines: [{ y: 2, runs: [{ text: 'ff' }] }, { y: 3, runs: [{ text: 'gg' }] }] }));
    s.moved(c);
    assert.equal(s.empty, true);
});

test('the tables of clusters and links are bounded, and start again when full', () => {
    const { v, c, read } = reader();
    for (let k = 0; k < 60; k++) {
        const n = (i) => k * 250 + i;
        const text = Array.from({ length: 250 }, (_, i) => `a\x03${String.fromCodePoint(0x300 + (n(i) % 112))}\x03${String.fromCodePoint(0x300 + (Math.floor(n(i) / 112) % 112))}`).join('');
        read(frame({ seq: k + 1, cols: 250, rows: 1, lines: [{ y: 0, runs: [{ text }] }] }));
        assert.ok(c.clusters.length <= 8192);
        assert.equal(checkCells(v, c), null, `frame ${k}`);
    }
    assert.ok(c.epoch > 0, 'the table never filled');
});

// A screen of more links or clusters than the tables used to hold rebuilt itself until the stack
// overflowed: nothing drawn, no ack, the machine stopped. A screen is read in one pass, whatever
// it holds, and keeps every link and mark it fits.
test('a screen of a link a cell, or of a cluster of 31 marks a cell, is read once and quickly', () => {
    const links = [], lines = [];
    let k = 0;
    for (let y = 0; y < 24; y++) {
        const runs = [];
        for (let x = 0; x < 80; x++) {
            links.push(`http://a/${k}`);
            runs.push({ link: ++k, text: 'x' });
        }
        lines.push({ y, runs });
    }
    // Links come at most 256 a frame: the screen over eight frames, the last naming them all.
    const { v, c, read } = reader();
    let t0 = performance.now();
    for (let f = 0; f < 8; f++) {
        const part = lines.slice(f * 3, f * 3 + 3);
        const ls = part.flatMap((l) => l.runs.map((r) => links[r.link - 1]));
        read(frame({ seq: f + 1, ...(f ? { key: false, base: f } : {}), cols: 80, rows: 24, links: ls,
            lines: part.map((l) => ({ y: l.y, runs: l.runs.map((r, i) => ({ link: i + 1, text: r.text })) })) }));
    }
    assert.ok(performance.now() - t0 < 500, `links: ${performance.now() - t0} ms`);
    assert.equal(checkCells(v, c), null);

    const r2 = reader();
    const marks = [];
    k = 0;
    for (let y = 0; y < 24; y++) {
        const runs = [];
        for (let x = 0; x < 80; x++, k++) {
            let s = 'a';
            for (let j = 0; j < 31; j++) s += `\x03${String.fromCodePoint(0x300 + ((j === 0 ? k % 100 : j === 1 ? Math.floor(k / 100) : j) % 112))}`;
            runs.push({ text: s });
        }
        marks.push({ y, runs });
    }
    t0 = performance.now();
    r2.read(frame({ seq: 1, cols: 80, rows: 24, lines: marks }));
    assert.ok(performance.now() - t0 < 500, `clusters: ${performance.now() - t0} ms`);
    assert.equal(checkCells(r2.v, r2.c), null);
});

test('a table that fills while a screen is rebuilt drops what does not fit, and does not rebuild again', () => {
    const { v, c, read } = reader();
    c.size(80, 24);
    c.clusterMax = 100;
    const lines = [];
    for (let y = 0; y < 24; y++) lines.push({ y, runs: [{ text: Array.from({ length: 80 }, (_, x) => `a\x03${String.fromCodePoint(0x300 + ((y * 80 + x) % 112))}\x03${String.fromCodePoint(0x300 + (Math.floor((y * 80 + x) / 112) % 112))}`).join('') }] });
    read(frame({ seq: 1, cols: 80, rows: 24, lines }));
    assert.ok(c.clusters.length <= 100);
    assert.ok(c.epoch <= 1, `${c.epoch} rebuilds`);
    assert.equal(c.text(0), 'à̀');
});
