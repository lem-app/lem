// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Loaded before any renderer: counts main-thread time in every animation
// frame and timer callback, the time from a frame's first callback until the
// browser has run the frame's style, layout and paint (a message posted from
// the frame runs after them), and with ?count every draw call; so that every
// renderer is measured by the same hands.
'use strict';
(() => {
    const now = () => performance.now();
    const H = (window.__H = {
        busy: 0, raf: 0, timers: 0, gl: 0, c2d: 0, draws: 0, frameMs: 0, frames: 0,
        writes: 0, parsed: 0, drawSeq: 0, lastDraw: 0, waiters: [], errors: [],
    });
    H.now = now;
    H.rawRAF = window.requestAnimationFrame.bind(window);
    H.rawSetTimeout = window.setTimeout.bind(window);
    const rawInterval = window.setInterval.bind(window);
    const after = new MessageChannel();
    let frameStart = -1;
    after.port1.onmessage = () => {
        if (frameStart < 0) return;
        H.frameMs += now() - frameStart;
        H.frames++;
        frameStart = -1;
    };
    window.requestAnimationFrame = function (cb) {
        return H.rawRAF(function (t) {
            H.raf++;
            const s = now();
            if (frameStart < 0) {
                frameStart = s;
                after.port2.postMessage(0);
            }
            try {
                return cb(t);
            } finally {
                H.busy += now() - s;
            }
        });
    };
    const wrapTimer = (orig) => function (cb, ms, ...a) {
        if (typeof cb !== 'function') return orig(cb, ms, ...a);
        return orig(function () {
            H.timers++;
            const s = now();
            try {
                return cb(...a);
            } finally {
                H.busy += now() - s;
            }
        }, ms);
    };
    window.setTimeout = wrapTimer(H.rawSetTimeout);
    window.setInterval = wrapTimer(rawInterval);

    if (new URLSearchParams(location.search).has('count')) {
        const wrap = (P, names, key) => {
            if (!P) return;
            for (const m of names) {
                const f = P[m];
                if (typeof f !== 'function') continue;
                P[m] = function (...a) {
                    H[key]++;
                    return f.apply(this, a);
                };
            }
        };
        wrap(window.WebGL2RenderingContext?.prototype, ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'clear'], 'gl');
        wrap(window.CanvasRenderingContext2D?.prototype, ['fillText', 'fillRect', 'drawImage', 'putImageData', 'clearRect', 'strokeRect'], 'c2d');
    }

    window.addEventListener('error', (e) => H.errors.push(String(e.message)));
    window.addEventListener('unhandledrejection', (e) => H.errors.push(String(e.reason?.stack ?? e.reason)));
    H.csp = [];
    document.addEventListener('securitypolicyviolation', (e) => H.csp.push(`${e.violatedDirective} ${e.blockedURI}`));

    // A renderer calls this after a draw: everything written so far is drawn.
    H.drawn = function () {
        const t = now();
        H.draws++;
        H.lastDraw = t;
        H.drawSeq = H.parsed;
        if (H.waiters.length) {
            const keep = [];
            for (const w of H.waiters) (w[0] <= H.drawSeq ? w[1](t) : keep.push(w));
            H.waiters = keep;
        }
    };
    H.waitDrawn = (idx) => new Promise((r) => (H.drawSeq >= idx ? r(H.lastDraw) : H.waiters.push([idx, r])));
    H.nextFrame = () => new Promise((r) => H.rawRAF(() => r(now())));
    H.sleep = (ms) => new Promise((r) => H.rawSetTimeout(r, ms));
})();
