// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Lem's row renderer (internal/control/web/draw.js), fed the frames the
// engine made of the same output.
import { RowRenderer } from '/web/draw.js';

export async function create(el, { fontSize, fontFamily, renderer, preserve }) {
    const H = window.__H;
    let pending = 0;
    const r = new RowRenderer(el, {
        fontSize, fontFamily, renderer, preserve,
        onDrawn: () => H.drawn(),
    });
    return {
        r,
        get kind() {
            return `rows-${r.kind}`;
        },
        // A message: one frame.
        write(msg, idx) {
            if (!r.apply(msg)) throw new Error('frame refused');
            pending = idx;
            H.parsed = Math.max(H.parsed, pending);
        },
        info: () => ({ cols: r.view.cols, rows: r.view.rows, kind: r.kind, stats: r.stats, memory: r.memory() }),
        text: () => { r.sync(); const out = []; for (let y = 0; y < r.cells.rows; y++) out.push(r.cells.rowText(y).replace(/\s+$/, '')); return out; },
        screen: () => {
            r.sync();
            const c = r.cells, out = [];
            for (let y = 0; y < c.rows; y++) {
                const row = [];
                for (let x = 0; x < c.cols; x++) {
                    const i = y * c.cols + x, f = c.flags[i];
                    if (f & 2) continue;
                    row.push([c.glyph[i] === 0 ? '' : c.text(i), f & 1 ? 2 : 1]);
                }
                out.push(row);
            }
            return out;
        },
        dispose: () => r.dispose(),
    };
}
