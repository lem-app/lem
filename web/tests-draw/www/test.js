// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The test page: renderers made and fed by the driver (run.mjs), which
// reads what they drew from screenshots.
import { RowRenderer } from '/web/draw.js';

const T = (window.__T = { r: [], errors: [], csp: [], drawn: [] });
window.addEventListener('error', (e) => T.errors.push(String(e.message)));
window.addEventListener('unhandledrejection', (e) => T.errors.push(String(e.reason?.stack ?? e.reason)));
document.addEventListener('securitypolicyviolation', (e) => T.csp.push(`${e.violatedDirective} ${e.blockedURI}`));
export const FONT = '"Liberation Mono", "WenQuanYi Zen Hei Mono", "Noto Color Emoji", monospace';

const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

T.mount = (opts = {}) => {
    const box = document.createElement('div');
    document.getElementById('t').append(box);
    const id = T.r.length;
    T.drawn.push(0);
    const links = { hovered: [], activated: [], left: 0 };
    const r = new RowRenderer(box, {
        fontFamily: FONT, fontSize: 14, ...opts,
        onDrawn: (seq) => {
            T.drawn[id] = seq;
        },
        links: {
            hover: (uri) => links.hovered.push(uri),
            leave: () => links.left++,
            activate: (e, uri) => {
                links.activated.push(uri);
                return e.ctrlKey || e.metaKey || e.pointerType === 'touch';
            },
        },
    });
    r.box = box;
    r.linkLog = links;
    T.r.push(r);
    return id;
};

// apply reads base64 frames in order and says which were taken.
T.apply = (id, frames) => frames.map((f) => T.r[id].apply(b64(f)));

// settled waits until the renderer has drawn all it was given.
T.settled = (id) => new Promise((res) => {
    const r = T.r[id];
    const check = () => (T.drawn[id] === r.view.seq && !r.scheduled ? res(true) : requestAnimationFrame(check));
    requestAnimationFrame(check);
});

T.geometry = (id) => {
    const r = T.r[id];
    const b = r.root.getBoundingClientRect();
    return { left: b.left, top: b.top, width: b.width, height: b.height, cols: r.view.cols, rows: r.view.rows, kind: r.kind, dpr: devicePixelRatio, cw: r.m.cw / r.m.scale, ch: r.m.ch / r.m.scale };
};

// find is the column where s starts in row y, or -1.
T.find = (id, y, s) => {
    const c = T.r[id].cells, map = [];
    const k = c.rowText(y, 0, c.cols, map).indexOf(s);
    return k < 0 ? -1 : map.indexOf(k);
};

T.ready = true;
