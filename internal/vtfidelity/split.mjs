// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Whether the frame's xterm.js finds a clipboard string (OSC 52) in bytes, however they are cut
// into writes. xterm.js reads each write on its own and carries a character or a sequence that a
// write cut over to the next, so what it makes of bytes depends on where they were cut; the
// engine controls none of the cuts. Each case is fed whole, cut in two at every place, a byte at a
// time, and, for a case that asks, in one write so long that xterm.js cuts it itself at each place
// (it parses 131072 bytes at a time).
//
//   node split.mjs CASES.json
//
// CASES.json: [{ hex, cuts, long, snapshot }], cuts an optional list of lists of places to cut at
// instead of every place. With snapshot, also hex, the case is what the frame feeds xterm.js at an
// attach: its own reset, the snapshot and its own end of one, each in a write, and then hex, cut
// at cuts. Output: [{ whole, cut }] in the cases' order: the clipboard strings found fed
// whole, and the first cutting that found any, as { at, found }, or null.
import { readFileSync } from 'node:fs';
import { SNAPSHOT_END, SNAPSHOT_RESET } from '../control/web/term.js';
import { frameTerminal, write } from './frame.mjs';

const PARSE = 131072;
const term = frameTerminal(80, 24);

// One feeding: the chunks in order, then a CAN, which ends whatever was left open without running
// a handler, and being ASCII ends a character left open too.
async function found(chunks) {
    term.clipboard = [];
    for (const c of chunks) term.write(c);
    await write(term, '\x18');
    return term.clipboard;
}

function pieces(data, cuts) {
    const out = [];
    let from = 0;
    for (const at of cuts) {
        out.push(data.subarray(from, at));
        from = at;
    }
    out.push(data.subarray(from));
    return out;
}

async function run(c) {
    let data = Buffer.from(c.hex, 'hex');
    if (c.snapshot !== undefined) {
        const head = [Buffer.from(SNAPSHOT_RESET), Buffer.from(c.snapshot, 'hex'), Buffer.from(SNAPSHOT_END)];
        const before = [];
        for (const h of head) before.push((before.at(-1) ?? 0) + h.length);
        const at = before.at(-1);
        c = { ...c, cuts: (c.cuts ?? [[]]).map((cuts) => [...before, ...cuts.map((n) => at + n)]) };
        data = Buffer.concat([...head, data]);
    }
    const whole = await found([data]);
    const tries = [];
    if (c.cuts) {
        for (const cuts of c.cuts) tries.push([cuts.join(','), pieces(data, cuts)]);
    } else {
        for (let at = 1; at < data.length; at++) tries.push([`${at}`, pieces(data, [at])]);
        tries.push(['every byte', pieces(data, Array.from({ length: Math.max(data.length - 1, 0) }, (_, i) => i + 1))]);
        if (c.long) {
            for (let at = 1; at < data.length; at++) {
                // NUL before it: xterm.js passes over each, where text would be drawn and scrolled.
                const one = Buffer.alloc(PARSE - at + data.length, 0x00);
                data.copy(one, PARSE - at);
                tries.push([`${at} of one long write`, [one]]);
            }
        }
    }
    for (const [at, chunks] of tries) {
        const got = await found(chunks);
        if (got.length > 0) return { whole, cut: { at, found: got } };
    }
    return { whole, cut: null };
}

const out = [];
const cases = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const t0 = Date.now();
for (const c of cases) {
    const t = Date.now();
    out.push(await run(c));
    if (Date.now() - t > 2000) process.stderr.write(`case ${out.length} of ${cases.length}: ${c.hex.length / 2} bytes, long ${!!c.long}, ${Date.now() - t} ms\n`);
}
process.stderr.write(`${cases.length} cases in ${Date.now() - t0} ms\n`);
process.stdout.write(JSON.stringify(out));
