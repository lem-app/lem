// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The bench page: ?r=xterm-dom|xterm-webgl|rows-webgl|rows-canvas|rows-dom,
// ?n terminals of 167x46 at one font. xterm.js is given the output and the
// row renderer the engine's frames of it, cut in the same places: a message
// each. The driver (run.mjs) calls window.__B.
const q = new URLSearchParams(location.search);
const R = q.get('r') ?? 'rows-webgl';
const H = window.__H;
const now = () => performance.now();
export const FONT = '"Liberation Mono", "WenQuanYi Zen Hei Mono", "Noto Color Emoji", monospace';
const OPTS = {
    cols: Number(q.get('cols') ?? 167),
    rows: Number(q.get('rows') ?? 46),
    fontSize: Number(q.get('fs') ?? 14),
    fontFamily: FONT,
    // rows-webglp: WebGL keeping its drawing and drawing only the rows that changed.
    renderer: R.split('-')[1].replace(/p$/, ''),
    preserve: R.endsWith('webglp'),
};
const N = Number(q.get('n') ?? 1);
// ?phone: the recordings at a phone's size, 45x40.
const SIZE = q.has('phone') ? '-phone' : '';
const el = document.getElementById('t');
let T = [];
H.mark = {};

function rng(seed) {
    return () => {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// write gives message k of a recording to every terminal.
H.write = (msg) => {
    const idx = ++H.writes;
    for (const t of T) t.write(msg, idx);
    return idx;
};

// msgs is a recording as this renderer takes it: the output between cuts,
// or the frames taken at them.
const cache = new Map();
async function msgs(name) {
    if (['first', 'echo', 'redraw'].includes(name)) name += SIZE;
    if (cache.has(name)) return cache.get(name);
    const rec = new Uint8Array(await (await fetch(`/rec/${name}.rows`)).arrayBuffer());
    const dv = new DataView(rec.buffer);
    const cuts = [], frames = [];
    for (let o = 0; o < rec.length;) {
        const cut = dv.getUint32(o, true), len = dv.getUint32(o + 4, true);
        cuts.push(cut);
        frames.push(rec.subarray(o + 8, o + 8 + len));
        o += 8 + len;
    }
    let out = frames;
    if (R.startsWith('xterm')) {
        const vt = new Uint8Array(await (await fetch(`/corpus/${name}.vt`)).arrayBuffer());
        out = cuts.map((c, i) => vt.subarray(i ? cuts[i - 1] : 0, c));
    }
    const bytes = cuts[cuts.length - 1];
    const m = { list: out, bytes };
    cache.set(name, m);
    return m;
}

// Messages arrive as separate tasks, as they do from the network, as fast
// as the page takes them.
function feed(list, from = 0, to = list.length) {
    return new Promise((res) => {
        const mc = new MessageChannel();
        let last = 0;
        mc.port1.onmessage = (e) => {
            const k = e.data;
            const s = now();
            last = H.write(list[k]);
            H.busy += now() - s;
            if (k === to - 1) {
                mc.port1.close();
                res(last);
            }
        };
        for (let k = from; k < to; k++) mc.port2.postMessage(k);
    });
}

function frameCounter() {
    let n = 0, on = true;
    const tick = () => {
        if (!on) return;
        n++;
        H.rawRAF(tick);
    };
    H.rawRAF(tick);
    return () => {
        on = false;
        return n;
    };
}

const snap = () => ({ busy: H.busy, raf: H.raf, timers: H.timers, gl: H.gl, c2d: H.c2d, draws: H.draws, frameMs: H.frameMs, frames: H.frames, t: now() });
const diff = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, b[k] - a[k]]));

const B = (window.__B = {
    R,
    OPTS,
    info: () => T.map((t) => t.info()),
    screen: () => T[0].screen(),
    text: () => T[0].text(),
    kind: () => T[0]?.kind,
    preload: async (name) => (await msgs(name)).list.length,
    dropCache: () => cache.clear(),

    async throughput(name) {
        const { list, bytes } = await msgs(name);
        await H.sleep(200);
        const stopFrames = frameCounter();
        const a = snap();
        const t0 = now();
        const last = await feed(list);
        const tFed = now();
        const tDrawn = await H.waitDrawn(last);
        const frames = stopFrames();
        const d = diff(a, snap());
        return { bytes, messages: list.length, ms: tDrawn - t0, fedMs: tFed - t0, mbps: bytes / 1048576 / ((tDrawn - t0) / 1000), frames, ...d };
    },

    // Keys at the prompt, at a typist's pace: from the message to the draw,
    // and to the frame after it, when the pixels are on their way.
    async echo(n = 60, seed = 7) {
        const { list } = await msgs('echo');
        const r = rng(seed);
        await H.waitDrawn(H.write(list[0]));
        const out = [];
        for (let i = 1; i <= n && i < list.length; i++) {
            await H.sleep(20 + r() * 17);
            const t0 = now();
            const idx = H.write(list[i]);
            const t1 = await H.waitDrawn(idx);
            const t2 = await H.nextFrame();
            out.push([t1 - t0, t2 - t0]);
        }
        return out;
    },

    // A full-screen program: every row new at every update, one each 16.7 ms.
    async redraw(seconds = 3, name = 'redraw') {
        const { list } = await msgs(name);
        await H.waitDrawn(H.write(list[0]));
        await H.sleep(200);
        const stopFrames = frameCounter();
        const a = snap();
        const t0 = now();
        let i = 1, last = 0;
        while (now() - t0 < seconds * 1000 && i < list.length) {
            const s = now();
            last = H.write(list[i++]);
            H.busy += now() - s;
            await H.sleep(Math.max(0, t0 + i * (1000 / 60) - now()));
        }
        await H.waitDrawn(last);
        const presented = stopFrames();
        const d = diff(a, snap());
        const updates = i - 1;
        return { updates, presented, ...d, scriptPerUpdate: d.busy / updates, framePerUpdate: d.frameMs / Math.max(1, d.frames) };
    },

    async idle(ms = 3000, hidden = false) {
        if (hidden) el.classList.add('hidden');
        await H.sleep(500);
        const a = snap();
        await H.sleep(ms);
        const d = diff(a, snap());
        el.classList.remove('hidden');
        return d;
    },

    async load(name) {
        const { list } = await msgs(name);
        return H.waitDrawn(await feed(list));
    },

    async memory() {
        const out = { jsHeap: performance.memory?.usedJSHeapSize ?? null, info: B.info() };
        if (self.crossOriginIsolated && performance.measureUserAgentSpecificMemory) {
            const m = await performance.measureUserAgentSpecificMemory().catch(() => null);
            if (m) out.uaBytes = m.bytes;
        }
        return out;
    },
});

async function start() {
    H.mark.start = now();
    const mod = await import(R.startsWith('xterm') ? './ad-xterm.js' : './ad-rows.js');
    if (document.fonts) await document.fonts.load(`${OPTS.fontSize}px ${FONT}`).catch(() => {});
    for (let i = 0; i < N; i++) {
        const box = document.createElement('div');
        el.append(box);
        T.push(await mod.create(box, OPTS));
    }
    H.mark.ready = now();
    if (q.has('first')) H.mark.firstDrawn = await B.load('first');
    H.ready = true;
}
start().catch((e) => {
    H.errors.push(String(e?.stack ?? e));
    H.failed = true;
});
