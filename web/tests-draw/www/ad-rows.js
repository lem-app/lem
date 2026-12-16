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
        dispose: () => r.dispose(),
    };
}
