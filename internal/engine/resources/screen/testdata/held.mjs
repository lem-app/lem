// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// For screen's TestRowsHeldCharacters: each case's screen in the frame's
// xterm.js, once fed every byte handed on, and once attached by the
// snapshot and fed the bytes handed on after its offset. Output: per case
// { whole, attached }, each the visible rows as lists of [chars, width].
//
//   node held.mjs CASES.json
//
// Each row starts with its wrap flag.
import { readFileSync } from 'node:fs';
import { SNAPSHOT_END, SNAPSHOT_RESET } from '../../../../control/web/term.js';
import { frameTerminal, write } from '../../../../vtfidelity/frame.mjs';

const cases = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const hex = (s) => Buffer.from(s, 'hex');

function screen(term) {
    const buf = term.buffer.active;
    const rows = [];
    for (let y = 0; y < term.rows; y++) {
        const line = buf.getLine(buf.baseY + y);
        // The row's wrap flag first, as a cell of its own.
        const cells = [[line.isWrapped ? 'wrapped' : '', 0]];
        for (let x = 0; x < term.cols; x++) {
            const c = line.getCell(x);
            cells.push([c.getChars(), c.getWidth()]);
        }
        rows.push(cells);
    }
    return rows;
}

const out = [];
for (const c of cases) {
    const whole = frameTerminal(c.cols, c.rows);
    await write(whole, hex(c.whole));
    const att = frameTerminal(c.cols, c.rows);
    await write(att, SNAPSHOT_RESET);
    await write(att, hex(c.snapshot));
    await write(att, SNAPSHOT_END);
    await write(att, hex(c.live));
    out.push({ whole: screen(whole), attached: screen(att) });
}
process.stdout.write(JSON.stringify(out));
