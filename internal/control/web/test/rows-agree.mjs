// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Reads the frames the engine's test made (screen's TestRowsMatchTheLibrary)
// with the browser's reader, and answers with the views it made of them: the
// digest of each view of each stream, and of each mutated frame the view it
// made after it, or "" when it refused the frame.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canon, RowsError, RowView } from '../rows.js';

const { streams, cases } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const hex = (s) => Uint8Array.from(Buffer.from(s, 'hex'));
const digest = (v) => createHash('sha256').update(canon(v), 'utf8').digest('hex');

const out = { streams: [], cases: [] };
let frames = 0, bytes = 0, took = 0;
for (const s of streams) {
    const v = new RowView();
    const d = [];
    for (const f of s.frames) {
        const b = hex(f);
        const t0 = performance.now();
        v.apply(b);
        took += performance.now() - t0;
        frames++;
        bytes += b.length;
        d.push(digest(v));
    }
    out.streams.push(d);
}
for (const c of cases) {
    const v = new RowView();
    for (const f of c.before) v.apply(hex(f));
    const was = digest(v);
    try {
        v.apply(hex(c.frame));
        out.cases.push(digest(v));
    } catch (e) {
        if (!(e instanceof RowsError)) throw e;
        if (digest(v) !== was) throw new Error('a refused frame changed the view');
        out.cases.push('');
    }
}
process.stdout.write(JSON.stringify(out));
process.stderr.write(`rows.js read ${frames} frames, ${bytes} bytes in ${took.toFixed(1)} ms\n`);
