// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The row renderer's tests and bench, in Playwright's Chromium, WebKit and
// Firefox. Runs in the box (Dockerfile), with no network.
//
//   node run.mjs unit                       # node's tests of the cells, selection and links
//   node run.mjs cells                      # the cells against the decoder, every frame of every recording
//   node run.mjs decode [rows module]       # the decoder's time and bytes made a frame, every recording
//   node run.mjs test [browsers] [filter]   # pictures, pixels, input, hostile frames
//   node run.mjs bench <browser> <renderers> [sections]
import { chromium, firefox, webkit } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { serve } from './server.mjs';
import { decode, encode } from './png.mjs';

const ENGINES = { chromium, webkit, firefox };
const BASE = 'http://127.0.0.1:8080';
const OUT = process.env.OUT ?? '/out';
const WEB = '/lem/internal/control/web';
const loadavg = () => readFileSync('/proc/loadavg', 'utf8').split(' ').slice(0, 3).map(Number);
mkdirSync(`${OUT}/shots`, { recursive: true });

function launchOpts(name) {
    if (name === 'chromium') {
        return { args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-precise-memory-info', '--js-flags=--expose-gc'] };
    }
    // Headless Firefox in a box without a GPU turns WebGL off; these ask for
    // its software path, as a machine without a usable GPU has.
    if (name === 'firefox') return { firefoxUserPrefs: { 'webgl.force-enabled': true, 'webgl.disabled': false } };
    return {};
}

// rec is a recording's frames: [{cut, frame}].
function rec(name) {
    const b = readFileSync(`/d/rec/${name}.rows`);
    const out = [];
    for (let o = 0; o < b.length;) {
        const cut = b.readUInt32LE(o), len = b.readUInt32LE(o + 4);
        out.push({ cut, frame: b.subarray(o + 8, o + 8 + len) });
        o += 8 + len;
    }
    return out;
}

// ---- node: what decoding a frame costs ----

// decodeBench reads every frame of each recording into a view, five times over, and says the
// median time a frame and the bytes made a frame. With a young generation larger than what a
// pass makes, nothing is collected inside a pass and the heap's growth is what it made.
async function decodeBench(mod = `${WEB}/rows.js`) {
    const { RowView } = await import(mod);
    const out = {};
    for (const f of readdirSync('/d/rec').filter((n) => n.endsWith('.rows')).sort()) {
        const name = f.slice(0, -5);
        const frames = rec(name).map((r) => r.frame);
        if (frames.length < 3) continue;
        const times = [], made = [];
        for (let pass = 0; pass < 6; pass++) {
            globalThis.gc?.();
            const h0 = process.memoryUsage().heapUsed;
            const v = new RowView();
            const t0 = process.hrtime.bigint();
            for (const fr of frames) v.apply(fr);
            const t1 = process.hrtime.bigint();
            const h1 = process.memoryUsage().heapUsed;
            // The first pass warms the code up.
            if (pass === 0) continue;
            times.push(Number(t1 - t0) / 1000 / frames.length);
            made.push((h1 - h0) / frames.length);
        }
        const med = (a) => a.sort((x, y) => x - y)[a.length >> 1];
        const bytes = frames.reduce((n, fr) => n + fr.length, 0) / frames.length;
        out[name] = { frames: frames.length, frameBytes: Math.round(bytes), usPerFrame: +med(times).toFixed(1), madePerFrame: Math.round(med(made)) };
        console.log(`${name.padEnd(16)} ${String(frames.length).padStart(5)} frames of ${String(Math.round(bytes)).padStart(6)} B: ${med(times).toFixed(1).padStart(7)} µs, ${String(Math.round(med(made))).padStart(8)} B made a frame`);
    }
    writeFileSync(`${OUT}/decode.json`, JSON.stringify(out, null, 1));
    return true;
}

// ---- node: the cells against the decoder ----

async function cells() {
    const { RowView } = await import(`${WEB}/rows.js`);
    const { Cells } = await import(`${WEB}/draw-cells.js`);
    const { checkCells } = await import(`${WEB}/test/draw-check.mjs`);
    let frames = 0, bad = 0;
    for (const f of readdirSync('/d/rec').filter((n) => n.endsWith('.rows')).sort()) {
        const name = f.slice(0, -5);
        const v = new RowView(), c = new Cells();
        let k = 0;
        for (const { frame } of rec(name)) {
            v.apply(frame);
            const nc = v.colours !== c.from;
            if (nc) {
                c.setTheme({}, v.colours);
                c.from = v.colours;
            }
            c.update(v, nc);
            const d = checkCells(v, c);
            frames++;
            if (d !== null) {
                bad++;
                console.log(`FAIL ${name} frame ${k}: ${d}`);
                break;
            }
            k++;
        }
        // Again, brought up to date only every fifth frame, as a draw does
        // when frames come faster than the screen draws.
        const v2 = new RowView(), c2 = new Cells();
        let j = 0;
        for (const { frame } of rec(name)) {
            v2.apply(frame);
            if (++j % 5 !== 0) continue;
            const nc = v2.colours !== c2.from;
            if (nc) {
                c2.setTheme({}, v2.colours);
                c2.from = v2.colours;
            }
            c2.update(v2, nc);
            const d = checkCells(v2, c2);
            if (d !== null) {
                bad++;
                console.log(`FAIL ${name} frame ${j - 1}, every fifth: ${d}`);
                break;
            }
        }
        console.log(`${name}: ${k} frames, cursor at ${v.cursor.x},${v.cursor.y}`);
    }
    console.log(`${frames} frames, ${bad} recordings differ`);
    return bad === 0;
}

// ---- browser tests ----

async function newPage(browser, { dpr = 1, csp = 'strict', viewport = { width: 1400, height: 900 }, touch = false } = {}) {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: dpr, hasTouch: touch });
    const p = await ctx.newPage();
    const logs = [];
    p.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') logs.push(`${m.type()}: ${m.text()}`);
    });
    p.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`));
    await p.goto(`${BASE}/www/test.html?csp=${csp}`);
    await p.waitForFunction(() => window.__T?.ready, null, { timeout: 30000 });
    return { ctx, p, logs };
}

const b64 = (frames) => frames.map((f) => Buffer.from(f).toString('base64'));
const mount = (p, opts = {}) => p.evaluate((o) => window.__T.mount(o), opts);
const feed = (p, id, frames) => p.evaluate(([id, fs]) => window.__T.apply(id, fs), [id, b64(frames)]);
const settle = (p, id) => p.evaluate((id) => window.__T.settled(id), id);
const geometry = (p, id) => p.evaluate((id) => window.__T.geometry(id), id);
const find = (p, id, y, s) => p.evaluate(([id, y, s]) => window.__T.find(id, y, s), [id, y, s]);

async function shot(p, id, name) {
    const g = await geometry(p, id);
    // WebKit's screenshots add a style element of Playwright's, which the
    // policy refuses: what is refused while one is taken is not the page's.
    const n = await p.evaluate(() => window.__T.csp.length);
    const buf = await p.screenshot({ clip: { x: g.left, y: g.top, width: g.width, height: g.height }, caret: 'initial' });
    await p.waitForTimeout(30);
    await p.evaluate((n) => {
        const c = window.__T.csp;
        window.__T.csp = c.slice(0, n).concat(c.slice(n).filter((v) => !v.startsWith('style-src-elem inline')));
    }, n);
    if (name) writeFileSync(`${OUT}/shots/${name}.png`, buf);
    const img = decode(buf);
    const at = (x, y) => {
        x = Math.min(img.width - 1, Math.max(0, Math.floor(x)));
        y = Math.min(img.height - 1, Math.max(0, Math.floor(y)));
        const i = (y * img.width + x) * 4;
        return [img.data[i], img.data[i + 1], img.data[i + 2]];
    };
    const cw = g.cw * g.dpr, ch = g.ch * g.dpr;
    return {
        g, img, buf, cw, ch, at,
        cell: (cx, cy, fx = 0.5, fy = 0.5) => at((cx + fx) * cw, (cy + fy) * ch),
        // Each pixel of a cell's box.
        box(cx, cy, w = 1, h = 1, fn) {
            for (let y = Math.round(cy * ch); y < Math.round((cy + h) * ch); y++) {
                for (let x = Math.round(cx * cw); x < Math.round((cx + w) * cw); x++) fn(at(x, y), x, y);
            }
        },
    };
}

const hex = (c) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
const near = (a, b, tol = 2) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
const bright = (c) => Math.max(...c) > 128;

class Fail extends Error {}
const ok = (cond, msg) => {
    if (!cond) throw new Fail(msg);
};

// compare holds a picture to the known one kept for it, if any: at most
// 0.2% of its pixels may differ by more than a little.
function compare(name, buf) {
    const known = `/d/src/golden/${name}.png`;
    if (!existsSync(known)) {
        mkdirSync(`${OUT}/golden-new`, { recursive: true });
        writeFileSync(`${OUT}/golden-new/${name}.png`, buf);
        return 'no known picture: written to golden-new';
    }
    const a = decode(readFileSync(known)), b = decode(buf);
    ok(a.width === b.width && a.height === b.height, `${name}: ${b.width}x${b.height}, the known picture is ${a.width}x${a.height}`);
    let off = 0;
    const d = new Uint8Array(a.data.length);
    for (let i = 0; i < a.data.length; i += 4) {
        const m = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]));
        if (m > 48) {
            off++;
            d[i] = 255;
        }
        d[i + 3] = 255;
    }
    if (off > 0) writeFileSync(`${OUT}/shots/${name}-diff.png`, encode({ width: a.width, height: a.height, data: d }));
    ok(off / (a.width * a.height) < 0.002, `${name}: ${off} pixels differ from the known picture`);
    return `${off} pixels differ`;
}

const KINDS = ['webgl', 'canvas', 'dom'];
const TESTS = [];
const t = (name, kinds, fn) => TESTS.push({ name, kinds, fn });

t('the sample is drawn as its known picture', KINDS, async ({ p, kind, bname, note }) => {
    const id = await mount(p, { renderer: kind });
    ok((await feed(p, id, rec('sample').map((r) => r.frame))).every(Boolean), 'a frame refused');
    await settle(p, id);
    const s = await shot(p, id, `${bname}-${kind}-sample`);
    note(`drawn with ${s.g.kind}`);
    note(compare(`${bname}-${s.g.kind}-sample`, s.buf));
});

t('left to choose, it draws with what suits the browser', ['auto'], async ({ p, note, bname, dpr }) => {
    // At 2 pixels on a phone's width WebKit is given the page's own rows.
    if (dpr === 2) await p.setViewportSize({ width: 400, height: 800 });
    const id = await mount(p, {});
    await feed(p, id, rec('sample').map((r) => r.frame));
    await settle(p, id);
    const kind = (await geometry(p, id)).kind;
    note(kind);
    if (dpr === 2 && bname === 'webkit') ok(kind === 'dom', `WebKit on a phone at 2: ${kind}`);
});

t('colours are the theme\'s, to the pixel', KINDS, async ({ p, kind }) => {
    const id = await mount(p, { renderer: kind });
    await feed(p, id, rec('sample').map((r) => r.frame));
    await settle(p, id);
    const s = await shot(p, id);
    const x = await find(p, id, 1, ' bg 24 ');
    ok(x > 0, 'no " bg 24 " in row 1');
    ok(near(s.cell(x, 1), [0x00, 0x5f, 0x87], 1), `a cell of colour 24 is ${hex(s.cell(x, 1))}`);
    ok(near(s.cell(99, 23), [0, 0, 0], 0), `the background is ${hex(s.cell(99, 23))}`);
    let red = false;
    s.box(0, 1, 3, 1, (c) => (red ||= c[0] > 150 && c[1] < 40 && c[2] < 40));
    ok(red, 'no red pixel in "red"');
    // Inverse: the cells of "inverse" have the text's colour behind them.
    const inv = await find(p, id, 0, 'inverse');
    ok(near(s.cell(inv, 0, 0.05, 0.05), [255, 255, 255], 1), `inverse's background is ${hex(s.cell(inv, 0, 0.05, 0.05))}`);
});

t('box drawing and blocks join without seams', ['webgl', 'canvas', 'dom'], async ({ p, kind, bname, note, dpr }) => {
    const id = await mount(p, { renderer: kind });
    await feed(p, id, rec('seams').map((r) => r.frame));
    await settle(p, id);
    const s = await shot(p, id, `${bname}-${kind}-seams${dpr > 1 ? '-dpr2' : ''}`);
    // The pixel row of ┼'s horizontal line, and the pixel column of its vertical one.
    const rowOf = () => {
        let best = 0, by = 0;
        for (let y = 0; y < Math.round(s.ch); y++) {
            let n = 0;
            for (let x = 0; x < Math.round(s.cw); x++) n += bright(s.at(x, y)) ? 1 : 0;
            if (n > best) [best, by] = [n, y];
        }
        return by;
    };
    const colOf = () => {
        let best = 0, bx = 0;
        for (let x = 0; x < Math.round(s.cw); x++) {
            let n = 0;
            for (let y = 0; y < Math.round(s.ch); y++) n += bright(s.at(x, y)) ? 1 : 0;
            if (n > best) [best, bx] = [n, x];
        }
        return bx;
    };
    const hy = rowOf(), vx = colOf();
    const gaps = [];
    for (let x = 0; x < Math.round(20 * s.cw); x++) if (!bright(s.at(x, hy))) gaps.push(`x ${x}`);
    for (let y = 0; y < Math.round(10 * s.ch); y++) if (!bright(s.at(vx, y))) gaps.push(`y ${y}`);
    let dark = 0;
    s.box(21, 0, 20, 10, (c) => (dark += c[0] < 250 ? 1 : 0));
    const msg = `${gaps.length} gaps in ┼ lines (${gaps.slice(0, 4).join(', ')}), ${dark} pixels of █ not white`;
    if (kind === 'dom' && dpr > 1 && gaps.length === 0 && dark <= 10 * Math.round(s.ch)) {
        // The page places a canvas at a half CSS pixel a pixel off: a block's edge, reported.
        note(`one column off: ${msg}`);
        return;
    }
    ok(gaps.length === 0 && dark === 0, msg);
});

t('the cursor: a block with the focus, hollow without', KINDS, async ({ p, kind }) => {
    const id = await mount(p, { renderer: kind });
    await feed(p, id, rec('sample').map((r) => r.frame));
    await settle(p, id);
    const { x, y } = await p.evaluate((id) => window.__T.r[id].view.cursor, id);
    let s = await shot(p, id);
    ok(near(s.cell(x, y), [0, 0, 0], 8), `unfocused, the middle of the cursor is ${hex(s.cell(x, y))}`);
    ok(bright(s.cell(x, y, 0.02, 0.5)), `unfocused, the cursor's left side is ${hex(s.cell(x, y, 0.02, 0.5))}`);
    await p.evaluate((id) => window.__T.r[id].root.focus(), id);
    await settle(p, id);
    await p.waitForTimeout(50);
    s = await shot(p, id);
    ok(near(s.cell(x, y), [255, 255, 255], 8), `focused, the cursor is ${hex(s.cell(x, y))}`);
});

t('wide characters take two cells and emoji keep their colours', KINDS, async ({ p, kind }) => {
    const id = await mount(p, { renderer: kind });
    await feed(p, id, rec('sample').map((r) => r.frame));
    await settle(p, id);
    const s = await shot(p, id);
    const x = await find(p, id, 2, '漢');
    ok(x === 0, `漢 at ${x}`);
    let right = 0;
    s.box(1, 2, 1, 1, (c) => (right += bright(c) ? 1 : 0));
    ok(right > 3, `the second cell of 漢 has ${right} bright pixels`);
    const e = await find(p, id, 2, '😀');
    let chroma = 0;
    s.box(e, 2, 2, 1, (c) => (chroma = Math.max(chroma, Math.max(...c) - Math.min(...c))));
    ok(chroma > 80, `😀 has no colour (${chroma})`);
});

t('selecting: a drag, a double click, a triple click over wrapped rows', KINDS, async ({ p, kind }) => {
    const id = await mount(p, { renderer: kind });
    await feed(p, id, rec('select').map((r) => r.frame));
    await settle(p, id);
    const g = await geometry(p, id);
    const at = (cx, cy) => [g.left + (cx + 0.5) * g.cw, g.top + (cy + 0.5) * g.ch];
    const sel = () => p.evaluate((id) => window.__T.r[id].getSelection(), id);
    await p.mouse.move(...at(0, 1));
    await p.mouse.down();
    await p.mouse.move(...at(30, 2), { steps: 4 });
    await p.mouse.move(...at(9, 3), { steps: 4 });
    await p.mouse.up();
    const line = 'wrapped:' + 'abcdefghij'.repeat(15);
    ok((await sel()) === line.slice(0, 130), `a drag selected ${JSON.stringify(await sel())}`);
    await settle(p, id);
    const s = await shot(p, id);
    ok(near(s.cell(5, 2, 0.5, 0.05), [77, 77, 77], 3), `a selected cell is ${hex(s.cell(5, 2, 0.5, 0.05))}`);
    ok(near(s.cell(20, 3, 0.5, 0.05), [0, 0, 0], 0), `a cell after the selection is ${hex(s.cell(20, 3, 0.5, 0.05))}`);
    await p.mouse.click(...at(22, 4), { clickCount: 2 });
    ok((await sel()) === 'here', `a double click selected ${JSON.stringify(await sel())}`);
    await p.mouse.click(...at(3, 2), { clickCount: 3 });
    ok((await sel()) === line, `a triple click selected ${JSON.stringify(await sel())}`);
});

t('copying writes the selection, and a program\'s copies write nothing', ['webgl'], async ({ p }) => {
    const id = await mount(p, { renderer: 'webgl' });
    const spy = () => p.evaluate(() => {
        window.__copies = [];
        const w = navigator.clipboard?.writeText;
        if (navigator.clipboard) navigator.clipboard.writeText = (t) => (window.__copies.push(['writeText', t]), w?.call(navigator.clipboard, t));
        const ex = document.execCommand.bind(document);
        document.execCommand = (c, ...a) => (window.__copies.push(['execCommand', c]), ex(c, ...a));
        window.addEventListener('copy', (e) => window.__copies.push(['copy', e.clipboardData?.getData('text/plain') ?? null]));
    });
    await spy();
    // A session that writes to the clipboard and asks for it (OSC 52), in a title and in text.
    await feed(p, id, rec('effects').map((r) => r.frame));
    await settle(p, id);
    await p.waitForTimeout(300);
    ok((await p.evaluate(() => window.__copies.length)) === 0, `the program's output reached the clipboard: ${JSON.stringify(await p.evaluate(() => window.__copies))}`);
    await p.evaluate((id) => {
        const r = window.__T.r[id];
        r.root.focus();
        r.selectAll();
        document.execCommand('copy');
    }, id);
    const copies = await p.evaluate(() => window.__copies);
    const want = await p.evaluate((id) => window.__T.r[id].getSelection(), id);
    const got = copies.find((c) => c[0] === 'copy');
    ok(got && got[1] === want && want.length > 0, `copied ${JSON.stringify(got)}, selected ${JSON.stringify(want.slice(0, 40))}`);
});

t('links: hovering finds them, a plain click opens nothing, Ctrl+click opens', ['webgl', 'dom'], async ({ p, kind }) => {
    const id = await mount(p, { renderer: kind });
    await feed(p, id, rec('sample').map((r) => r.frame));
    await settle(p, id);
    const g = await geometry(p, id);
    const at = (cx, cy) => [g.left + (cx + 0.5) * g.cw, g.top + (cy + 0.5) * g.ch];
    const log = () => p.evaluate((id) => window.__T.r[id].linkLog, id);
    await p.mouse.move(...at(2, 3));
    ok((await log()).hovered.includes('https://example.com/docs'), `hovered ${JSON.stringify((await log()).hovered)}`);
    const bare = await find(p, id, 3, 'https://lem');
    await p.mouse.move(...at(bare + 5, 3));
    ok((await log()).hovered.includes('https://lem.example/path?q=1'), `hovered ${JSON.stringify((await log()).hovered)}`);
    await p.mouse.click(...at(bare + 5, 3), { modifiers: ['Control'] });
    ok((await log()).activated.includes('https://lem.example/path?q=1'), `activated ${JSON.stringify((await log()).activated)}`);
    await p.mouse.move(...at(50, 10));
    ok((await log()).left > 0, 'no leave');
});

t('a screen reader is given the screen\'s text', ['webgl'], async ({ p }) => {
    const id = await mount(p, { renderer: 'webgl' });
    await feed(p, id, rec('sample').map((r) => r.frame));
    await feed(p, id, rec('echo').slice(0, 1).map((r) => r.frame));
    await settle(p, id);
    await feed(p, id, rec('echo').slice(1, 6).map((r) => r.frame));
    await p.waitForTimeout(500);
    const text = await p.evaluate((id) => window.__T.r[id].root.querySelector('[role=document]').textContent, id);
    ok(text.includes('script0.sh'), `the mirror holds ${JSON.stringify(text.slice(0, 60))}`);
    const live = await p.evaluate((id) => window.__T.r[id].root.querySelector('[aria-live]').textContent, id);
    ok(live.length > 0, 'nothing read out');
});

t('hostile frames are refused or drawn, and never break the page', KINDS, async ({ p, kind, note }) => {
    const id = await mount(p, { renderer: kind });
    const res = await p.evaluate(async ([id]) => {
        const { frame } = await import('/web/test/rows-enc.mjs');
        const r = window.__T.r[id];
        let seed = 7;
        const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
        const out = { refused: 0, taken: 0 };
        const take = (f) => (r.apply(f) ? out.taken++ : out.refused++);
        // Random bytes.
        for (let i = 0; i < 300; i++) take(Uint8Array.from({ length: (rnd() * 200) | 0 }, () => (rnd() * 256) | 0));
        // A good frame, then that frame broken a byte at a time.
        const good = frame({ cols: 40, rows: 10, lines: [{ y: 0, runs: [{ text: 'hello \x01漢 e\x03́' }] }] });
        for (let i = 0; i < 300; i++) {
            const f = good.slice();
            f[(rnd() * f.length) | 0] = (rnd() * 256) | 0;
            take(f);
        }
        // A screen as large as a frame may name.
        const big = 'X'.repeat(1000);
        take(frame({ seq: 9, cols: 1000, rows: 1000, cursor: { x: 999, y: 999, flags: 5, shape: 1 }, lines: Array.from({ length: 1000 }, (_, y) => ({ y, runs: [{ text: big }] })) }));
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        out.big = { w: r.surface.width ?? null, h: r.surface.height ?? null, kind: r.kind };
        // Every cell a cluster of 32 characters; then thousands of glyphs, past the atlas.
        const marks = Array.from({ length: 31 }, (_, i) => String.fromCodePoint(0x300 + i)).join('\x03');
        take(frame({ seq: 10, cols: 80, rows: 24, lines: Array.from({ length: 24 }, (_, y) => ({ y, runs: [{ text: `a\x03${marks}`.repeat(80) }] })) }));
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        let k = 0x4e00;
        for (let n = 0; n < 6; n++) {
            const lines = Array.from({ length: 50 }, (_, y) => ({ y, runs: [{ text: Array.from({ length: 100 }, () => `\x01${String.fromCodePoint(k++)}`).join('') }] }));
            take(frame({ seq: 11 + n, cols: 200, rows: 50, lines }));
            await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        }
        // A title and links of the most bytes, odd text.
        take(frame({ seq: 20, cols: 20, rows: 2, title: '‮'.repeat(1000), links: ['javascript:alert(1)'], lines: [{ y: 0, runs: [{ link: 1, text: 'click me' }] }] }));
        out.kind = r.kind;
        return out;
    }, [id]);
    note(`${res.taken} taken, ${res.refused} refused; 1000x1000 drawn on ${res.big.w}x${res.big.h} by ${res.big.kind}`);
    ok(res.refused > 500, `only ${res.refused} refused`);
    if (res.big.w !== null) ok(res.big.w <= 8192 && res.big.h <= 8192 && res.big.w * res.big.h <= 16 << 20, `a canvas of ${res.big.w}x${res.big.h}`);
    // And the page still draws what it is given.
    ok((await feed(p, id, rec('sample').map((r) => r.frame))).every(Boolean), 'the sample refused after');
    await settle(p, id);
    const s = await shot(p, id);
    ok(near(s.cell(99, 23), [0, 0, 0], 0) && s.g.cols === 100, `after: ${s.g.cols} columns, ${hex(s.cell(99, 23))}`);
});

// More different glyphs on one screen than the atlases hold at a ratio of 3 (wide CJK, two
// slots each): drawn right all the same, and a second such screen of glyphs not seen before as
// well. Held to the same renderer drawing each half of the screen alone, which fits; the
// atlases stay bounded.
t('a screen of more glyphs than the atlases hold is drawn right, at ratio 3', ['webgl'], async ({ p, note, bname }) => {
    await p.setViewportSize({ width: 1100, height: 760 });
    const COLS = 120, ROWS = 40, HALF = ROWS / 2;
    // Rows from y0 to y1 (not taken in) of the screen whose glyphs start at from.
    const screen = (from, seq, y0 = 0, y1 = ROWS) => p.evaluate(async ([from, seq, cols, rows, y0, y1]) => {
        const { frame } = await import('/web/test/rows-enc.mjs');
        const lines = [];
        for (let y = y0; y < y1; y++) {
            let k = from + y * (cols / 2);
            lines.push({ y, runs: [{ text: Array.from({ length: cols / 2 }, () => `\x01${String.fromCodePoint(k++)}`).join('') }] });
        }
        return btoa(String.fromCharCode(...frame({ seq, cols, rows, lines })));
    }, [from, seq, COLS, ROWS, y0, y1]);
    const starts = [0x4e00, 0x4e00 + (COLS / 2) * ROWS];
    // Each wide cell's picture in 8 by 8 blocks of its mean brightness.
    const N = 8;
    const blocks = (s, y0, y1) => {
        const out = [];
        for (let y = y0; y < y1; y++) {
            for (let x = 0; x < COLS; x += 2) {
                const v = new Array(N * N).fill(0), n = new Array(N * N).fill(0);
                s.box(x, y, 2, 1, (c, px, py) => {
                    const bx = Math.min(N - 1, Math.floor(((px / s.cw) - x) * N / 2)), by = Math.min(N - 1, Math.floor(((py / s.ch) - y) * N));
                    v[by * N + bx] += (c[0] + c[1] + c[2]) / 3;
                    n[by * N + bx]++;
                });
                out.push(v.map((a, i) => a / Math.max(1, n[i])));
            }
        }
        return out;
    };
    const drawn = async (frames, y0, y1) => {
        const id = await mount(p, { renderer: 'webgl' });
        const out = [];
        for (const f of frames) {
            await p.evaluate(([id, f]) => window.__T.apply(id, [f]), [id, f]);
            await settle(p, id);
            out.push(blocks(await shot(p, id), y0, y1));
        }
        const st = await p.evaluate((id) => {
            const r = window.__T.r[id], b = r.backend;
            const out = b.kind !== 'webgl' ? { kind: b.kind } : { kind: b.kind, passes: b.passes, mono: b.mono.bytes(), colour: b.colour.bytes(), slots: b.mono.slotsX * b.mono.maxRows, dpr: devicePixelRatio };
            r.dispose();
            r.box.remove();
            return out;
        }, id);
        return { out, st };
    };
    const whole = await drawn([await screen(starts[0], 1), await screen(starts[1], 2)], 0, ROWS);
    const st = whole.st;
    if (st.kind !== 'webgl' && bname === 'firefox') {
        note('no WebGL in Firefox here');
        return;
    }
    note(`ratio ${st.dpr}; ${st.passes} draws in passes; atlases ${(st.mono / 1048576).toFixed(1)} + ${(st.colour / 1048576).toFixed(1)} MiB, ${st.slots} slots for ${COLS * ROWS} a screen`);
    ok(st.kind === 'webgl', `drawn with ${st.kind}`);
    ok(st.slots < COLS * ROWS, 'the screen fit the atlases: nothing was tested');
    ok(st.passes >= 2, `${st.passes} draws in passes`);
    ok(st.mono <= 2048 * 2048 && st.colour <= 1024 * 1024 * 4, 'an atlas past its bound');
    for (let k = 0; k < starts.length; k++) {
        const top = await drawn([await screen(starts[k], 1, 0, HALF)], 0, HALF);
        const bottom = await drawn([await screen(starts[k], 1, HALF, ROWS)], HALF, ROWS);
        ok(top.st.passes === 0 && bottom.st.passes === 0, 'half a screen did not fit');
        const ref = [...top.out[0], ...bottom.out[0]], a = whole.out[k];
        let bad = 0, worst = 0;
        for (let i = 0; i < a.length; i++) {
            const d = a[i].reduce((n, x, j) => Math.max(n, Math.abs(x - ref[i][j])), 0);
            worst = Math.max(worst, d);
            if (d > 8) bad++;
        }
        note(`screen ${k + 1}: ${bad} of ${a.length} glyphs differ, worst block by ${worst.toFixed(1)}`);
        ok(bad === 0, `screen ${k + 1}: ${bad} glyphs drawn wrong`);
    }
});

// Left to choose, a grid that takes under a sixth of the screen draws with the page's rows and
// a larger one with WebGL, which keeps it down to a twelfth; a resize across the bound changes
// the way at once, never showing an empty grid.
t('left to choose, a small grid draws with the page\'s rows and a large one with WebGL, switching with no empty frame', ['webgl'], async ({ p, bname, note, dpr }) => {
    if (bname === 'firefox') return note('no WebGL in Firefox here');
    const id = await mount(p, { renderer: 'auto', caveat: false });
    const kinds = await p.evaluate(async (id) => {
        const { frame } = await import('/web/test/rows-enc.mjs');
        const r = window.__T.r[id];
        const out = [];
        const blank = [];
        // Every animation frame: the grid shows a way to draw and its surface.
        let watching = true;
        const watch = () => {
            if (!watching) return;
            if (r.backend === null || !r.root.contains(r.surface)) blank.push(r.view.cols);
            requestAnimationFrame(watch);
        };
        requestAnimationFrame(watch);
        const show = async (seq, cols, rows) => {
            r.apply(frame({ seq, cols, rows, lines: [{ y: 0, runs: [{ text: `grid ${cols}x${rows}` }] }] }));
            await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
            out.push([`${cols}x${rows}`, r.kind]);
        };
        await show(1, 40, 20);
        await show(2, 100, 30);
        await show(3, 45, 30);
        await show(4, 20, 20);
        watching = false;
        return { out, blank };
    }, id);
    note(JSON.stringify(kinds.out));
    // WebKit at 2 pixels to the CSS pixel takes the page's rows at every size (draw.js).
    const big = bname === 'webkit' && dpr === 2 ? 'dom' : 'webgl';
    ok(JSON.stringify(kinds.out) === JSON.stringify([['40x20', 'dom'], ['100x30', big], ['45x30', big], ['20x20', 'dom']]), JSON.stringify(kinds.out));
    ok(kinds.blank.length === 0, `an empty grid at ${kinds.blank.join(', ')}`);
});

// The pictures of borders, blocks and powerline at ratios 1, 2 and 3, written to shots/ to set
// beside xterm.js's; and the powerline arrows meet the background they point from without a
// gap: the column of an arrow's back edge is its colour from top to bottom.
t('pictures: borders, blocks and powerline, and arrows that meet their backgrounds', KINDS, async ({ p, kind, bname, note }) => {
    for (const dpr of [1, 2, 3]) {
        const ctx = await p.context().browser().newContext({ viewport: { width: 900, height: 400 }, deviceScaleFactor: dpr });
        const q = await ctx.newPage();
        await q.goto(`${BASE}/www/test.html?csp=strict`);
        await q.waitForFunction(() => window.__T?.ready, null, { timeout: 30000 });
        for (const name of ['pic-borders', 'pic-blocks', 'pic-powerline']) {
            const id = await mount(q, { renderer: kind });
            await feed(q, id, rec(name).map((r) => r.frame));
            await settle(q, id);
            const s = await shot(q, id, `${name}-${bname}-${kind}-x${dpr}`);
            if (name === 'pic-powerline') {
                // Row 0: " user " is 6 cells, then the arrow at column 6, blue on green.
                let gaps = 0;
                for (let py = Math.ceil(0.1 * s.ch); py < Math.floor(0.9 * s.ch); py++) {
                    const c = s.at(6 * s.cw, py);
                    if (!(c[2] > c[1] && c[2] > 100)) gaps++;
                }
                ok(gaps === 0, `x${dpr}: the arrow's back edge misses its colour on ${gaps} rows of pixels`);
            }
            await q.evaluate((id) => { const r = window.__T.r[id]; r.dispose(); r.box.remove(); }, id);
        }
        await ctx.close();
    }
    note('shots/pic-*.png');
});

t('a lost WebGL context gives way to the 2D canvas', ['webgl'], async ({ p, note }) => {
    const id = await mount(p, { renderer: 'webgl' });
    await feed(p, id, rec('sample').map((r) => r.frame));
    await settle(p, id);
    const before = (await geometry(p, id)).kind;
    if (before !== 'webgl') return note(`no WebGL here: ${before}`);
    await p.evaluate((id) => window.__T.r[id].backend.gl.getExtension('WEBGL_lose_context').loseContext(), id);
    await p.waitForTimeout(100);
    await settle(p, id);
    const s = await shot(p, id);
    ok(s.g.kind === 'canvas', `after the loss: ${s.g.kind}`);
    ok(near(s.cell(await find(p, id, 1, ' bg 24 '), 1), [0x00, 0x5f, 0x87], 1), 'not drawn again');
});

t('more terminals than a page has contexts all draw', ['webgl'], async ({ p, note }) => {
    await p.setViewportSize({ width: 1400, height: 8000 });
    const ids = [];
    for (let i = 0; i < 20; i++) ids.push(await mount(p, { renderer: 'webgl', fontSize: 6 }));
    for (const id of ids) {
        await feed(p, id, rec('first').map((r) => r.frame));
        await settle(p, id);
    }
    await p.waitForTimeout(200);
    for (const id of ids) await settle(p, id);
    const kinds = await p.evaluate((ids) => ids.map((id) => window.__T.r[id].kind), ids);
    const counts = kinds.reduce((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), {});
    note(JSON.stringify(counts));
    for (const id of ids) {
        const s = await shot(p, id);
        let lit = 0;
        s.box(0, 0, 10, 2, (c) => (lit += bright(c) ? 1 : 0));
        ok(lit > 10, `terminal ${id} (${s.g.kind}) shows nothing`);
    }
});

t('idle, nothing is drawn; hidden, nothing is drawn until shown', KINDS, async ({ p, kind }) => {
    const id = await mount(p, { renderer: kind });
    await feed(p, id, rec('echo').slice(0, 1).map((r) => r.frame));
    await settle(p, id);
    const draws = () => p.evaluate((id) => window.__T.r[id].stats.draws, id);
    const d0 = await draws();
    await p.waitForTimeout(1000);
    ok((await draws()) === d0, `idle: ${(await draws()) - d0} draws`);
    await p.evaluate((id) => (window.__T.r[id].box.style.display = 'none'), id);
    await p.waitForTimeout(200);
    await feed(p, id, rec('echo').slice(1, 20).map((r) => r.frame));
    await p.waitForTimeout(300);
    ok((await draws()) === d0, `hidden: ${(await draws()) - d0} draws`);
    await p.evaluate((id) => (window.__T.r[id].box.style.display = ''), id);
    // The frames were taken while hidden (acked, as read out of sight): the draw comes as shown.
    await p.waitForFunction(([id, d0]) => window.__T.r[id].stats.draws > d0, [id, d0], { timeout: 5000 }).catch(() => {});
    await settle(p, id);
    ok((await draws()) === d0 + 1, `shown: ${(await draws()) - d0} draws`);
});

// The terminal left the screen after a frame came and before it was drawn: the frame is read
// out of sight and acked, or the machine would send nothing more until it is shown again.
t('a frame that goes out of sight before its draw is acked as read out of sight', KINDS, async ({ p, kind }) => {
    const id = await mount(p, { renderer: kind });
    await feed(p, id, rec('sample').map((r) => r.frame));
    await settle(p, id);
    const r = await p.evaluate(async (id) => {
        const { screen } = await import('/web/test/rows-enc.mjs');
        const r = window.__T.r[id];
        r.apply(screen(100, 24, ['later'], { seq: 9, epoch: 5 }));
        // What the IntersectionObserver sets as the terminal leaves the screen.
        r.visible = false;
        await new Promise((res) => setTimeout(res, 1000));
        return { acked: window.__T.drawn[id], at: r.view.seq, text: r.cells.rowText(0).trim() };
    }, id);
    ok(r.acked === r.at, `frame ${r.at}, acked ${r.acked}`);
    ok(r.text === 'later', `the cells read ${JSON.stringify(r.text)}`);
});

t('a key is drawn in the next frame', KINDS, async ({ p, kind }) => {
    const id = await mount(p, { renderer: kind });
    const frames = rec('echo').map((r) => r.frame);
    await feed(p, id, frames.slice(0, 1));
    await settle(p, id);
    const late = await p.evaluate(async ([id, fs]) => {
        const r = window.__T.r[id];
        const late = [];
        for (const f of fs) {
            await new Promise((res) => setTimeout(res, 20));
            r.apply(Uint8Array.from(atob(f), (c) => c.charCodeAt(0)));
            const seq = r.view.seq;
            // Asked for after the renderer's: runs after it, in the same frame.
            await new Promise((res) => requestAnimationFrame(res));
            if (window.__T.drawn[id] !== seq) late.push(seq);
        }
        return late;
    }, [id, b64(frames.slice(1, 30))]);
    ok(late.length === 0, `frames not drawn in the next frame: ${late.join(', ')}`);
});

t('a theme of its own, and the device pixel ratio', ['webgl', 'canvas'], async ({ p, kind }) => {
    const id = await mount(p, { renderer: kind, theme: { background: '#102030', foreground: '#e0e0e0' } });
    await feed(p, id, rec('sample').map((r) => r.frame));
    await settle(p, id);
    const s = await shot(p, id);
    ok(near(s.cell(99, 23), [0x10, 0x20, 0x30], 0), `the background is ${hex(s.cell(99, 23))}`);
    await p.evaluate((id) => window.__T.r[id].setTheme({ background: '#300000' }), id);
    await settle(p, id);
    const s2 = await shot(p, id);
    ok(near(s2.cell(99, 23), [0x30, 0, 0], 0), `after setTheme: ${hex(s2.cell(99, 23))}`);
    const size = await p.evaluate((id) => {
        const r = window.__T.r[id];
        return [r.surface.width, r.view.cols * r.m.cw, devicePixelRatio];
    }, id);
    ok(size[0] === size[1], `canvas ${size[0]} px for ${size[1]}`);
});

t('the fidelity recordings draw', ['webgl', 'canvas'], async ({ p, kind, bname }) => {
    for (const name of ['shell', 'vim', 'htop', 'styles', 'wide', 'modes', 'resize']) {
        const id = await mount(p, { renderer: kind });
        const res = await feed(p, id, rec(name).map((r) => r.frame));
        ok(res.every(Boolean), `${name}: a frame refused`);
        await settle(p, id);
        await shot(p, id, `${bname}-${kind}-${name}`);
        await p.evaluate((id) => {
            window.__T.r[id].dispose();
            window.__T.r[id].box.remove();
        }, id);
    }
});

// What a key and the mouse send, with the switch on, held to what xterm.js
// sends for the same events under the same modes, the modes told one by the
// frames and the other by the byte stream.
t('keys and the mouse send what xterm.js sends, mode by mode', ['input'], async ({ p, note }) => {
    await p.goto(`${BASE}/www/input.html?csp=bench`);
    await p.waitForFunction(() => window.__I?.ready, null, { timeout: 30000 });
    const MODES = [
        [0, ''], [1, '\x1b[?1h'], [2, '\x1b='], [3, '\x1b[?1h\x1b='], [4, '\x1b[?2004h'],
    ];
    const KEYS = [];
    const add = (key, code, keyCode) => KEYS.push({ key, code, keyCode });
    for (let c = 65; c <= 90; c++) add(String.fromCharCode(c + 32), `Key${String.fromCharCode(c)}`, c);
    for (let c = 48; c <= 57; c++) add(String.fromCharCode(c), `Digit${String.fromCharCode(c)}`, c);
    for (const [k, code, kc] of [['Enter', 'Enter', 13], ['Tab', 'Tab', 9], ['Backspace', 'Backspace', 8], ['Escape', 'Escape', 27], [' ', 'Space', 32],
        ['ArrowUp', 'ArrowUp', 38], ['ArrowDown', 'ArrowDown', 40], ['ArrowLeft', 'ArrowLeft', 37], ['ArrowRight', 'ArrowRight', 39],
        ['Home', 'Home', 36], ['End', 'End', 35], ['PageUp', 'PageUp', 33], ['PageDown', 'PageDown', 34], ['Insert', 'Insert', 45], ['Delete', 'Delete', 46],
        ['-', 'Minus', 189], ['=', 'Equal', 187], ['[', 'BracketLeft', 219], [']', 'BracketRight', 221], ['\\', 'Backslash', 220], [';', 'Semicolon', 186],
        ["'", 'Quote', 222], [',', 'Comma', 188], ['.', 'Period', 190], ['/', 'Slash', 191], ['`', 'Backquote', 192]]) add(k, code, kc);
    for (let i = 1; i <= 12; i++) add(`F${i}`, `F${i}`, 111 + i);
    const MODS = [{}, { shiftKey: true }, { ctrlKey: true }, { altKey: true }, { ctrlKey: true, shiftKey: true }, { altKey: true, shiftKey: true }, { ctrlKey: true, altKey: true }];
    let cases = 0;
    const diffs = [];
    for (const [modes, seqs] of MODES) {
        await p.evaluate(([m, s]) => window.__I.set(m, 0, s), [modes, '\x1b[?1l\x1b>\x1b[?2004l' + seqs]);
        const r = await p.evaluate(([keys, mods]) => {
            const out = [];
            for (const k of keys) {
                for (const m of mods) {
                    const key = m.shiftKey && k.key.length === 1 ? k.key.toUpperCase() : k.key;
                    window.__I.key({ ...k, key, ...m });
                    out.push([`${JSON.stringify(m)} ${k.code}`, window.__I.take()]);
                }
            }
            return out;
        }, [KEYS, MODS]);
        for (const [what, o] of r) {
            cases++;
            if (JSON.stringify(o.ref) !== JSON.stringify(o.rows)) diffs.push(`modes ${modes} ${what}: xterm ${JSON.stringify(o.ref)}, rows ${JSON.stringify(o.rows)}`);
        }
    }
    // The mouse: every tracking and format, presses, releases, drags, the wheel, with modifiers.
    const TRACK = [[1, '\x1b[?9h'], [2, '\x1b[?1000h'], [3, '\x1b[?1002h'], [4, '\x1b[?1003h']];
    const FORMAT = [[0, ''], [1, '\x1b[?1005h'], [2, '\x1b[?1015h'], [3, '\x1b[?1006h']];
    const OFF = '\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1015l\x1b[?1006l';
    for (const [tr, ts] of TRACK) {
        for (const [fm, fs] of FORMAT) {
            await p.evaluate(([m, s]) => window.__I.set(0, m, s), [tr | (fm << 3), OFF + ts + fs]);
            const r = await p.evaluate(() => {
                const I = window.__I, out = [];
                const ev = (name, f) => {
                    f();
                    out.push([name, I.take()]);
                };
                for (const [b, buttons] of [[0, 1], [1, 4], [2, 2]]) {
                    for (const mods of [{}, { ctrlKey: true }, { altKey: true }]) {
                        ev(`down ${b} ${JSON.stringify(mods)}`, () => I.mouse('mousedown', 3, 4, { button: b, buttons, ...mods }));
                        ev(`drag ${b}`, () => I.mouse('mousemove', 7, 5, { button: b, buttons, ...mods }));
                        ev(`up ${b}`, () => I.mouse('mouseup', 7, 5, { button: b, buttons: 0, ...mods }));
                    }
                }
                ev('move', () => I.mouse('mousemove', 10, 10, { buttons: 0 }));
                ev('wheel up', () => I.mouse('wheel', 2, 2, { deltaY: -100 }));
                ev('wheel down', () => I.mouse('wheel', 2, 2, { deltaY: 100 }));
                return out;
            });
            for (const [what, o] of r) {
                cases++;
                if (JSON.stringify(o.ref) !== JSON.stringify(o.rows)) diffs.push(`mouse ${tr}/${fm} ${what}: xterm ${JSON.stringify(o.ref)}, rows ${JSON.stringify(o.rows)}`);
            }
        }
    }
    note(`${cases} cases, ${diffs.length} differ`);
    if (diffs.length) writeFileSync(`${OUT}/input-diffs.txt`, diffs.join('\n'));
    ok(diffs.length === 0, diffs.slice(0, 6).join('\n     '));
});

// A screen of a link a cell, or of 31 marks a cell, at 167x46: read, drawn and acked within a
// few tens of ms, where it once rebuilt itself until the stack overflowed and froze the page.
t('a screen of a link or a cluster a cell is drawn at once', ['dom', 'webgl'], async ({ p, kind, note }) => {
    const id = await mount(p, { renderer: kind });
    const res = await p.evaluate(async ([id]) => {
        const { frame } = await import('/web/test/rows-enc.mjs');
        const r = window.__T.r[id];
        const COLS = 167, ROWS = 46, out = {};
        let seq = 0;
        for (const what of ['links', 'clusters']) {
            const frames = [];
            let k = 0;
            // Links come 256 a frame at most: the screen in frames of a row and a half.
            for (let y0 = 0; y0 < ROWS;) {
                const links = [], lines = [];
                for (let y = y0; y < ROWS && (what === 'clusters' || links.length + COLS <= 256); y++, y0++) {
                    const runs = [];
                    for (let x = 0; x < COLS; x++, k++) {
                        if (what === 'links') {
                            links.push(`http://a/${k}`);
                            runs.push({ link: links.length, text: 'x' });
                        } else {
                            let t = 'a';
                            for (let j = 0; j < 31; j++) t += `\x03${String.fromCodePoint(0x300 + ((j === 0 ? k % 100 : j === 1 ? Math.floor(k / 100) : j) % 112))}`;
                            runs.push({ text: t });
                        }
                    }
                    lines.push({ y, runs });
                }
                seq++;
                frames.push(frame({ seq, ...(frames.length ? { key: false, base: seq - 1 } : {}), cols: COLS, rows: ROWS, links, lines }));
            }
            const t0 = performance.now();
            for (const f of frames) if (!r.apply(f)) throw new Error('refused');
            r.frame();
            out[what] = { ms: Math.round(performance.now() - t0), acked: window.__T.drawn[id] === r.view.seq, last: r.cells.text(r.cells.cols * r.cells.rows - 1) };
        }
        return out;
    }, [id]);
    note(JSON.stringify(res));
    // WebGL draws each of the 7,682 different clusters into its atlas, a glyph at a time: its
    // bound is that of a page that answers, not of a fast one.
    const most = kind === 'webgl' ? 2000 : 250;
    for (const [w, v] of Object.entries(res)) {
        ok(v.acked, `${w}: not acked`);
        ok(v.ms < most, `${w}: ${v.ms} ms`);
    }
    ok(res.clusters.last.length === 32, `the last cell holds ${res.clusters.last.length} characters`);
});

// A stream opened again (a reconnect) goes on from the rows held, while term.js has reset
// xterm.js: the program's modes, which change what keys and a paste send, are set on it again.
t('a stream opened again sets the program\'s modes on xterm.js again', ['input'], async ({ p, note }) => {
    await p.goto(`${BASE}/www/input.html?csp=bench`);
    await p.waitForFunction(() => window.__I?.ready, null, { timeout: 30000 });
    const res = await p.evaluate(async () => {
        const { RowsView } = await import('/web/term-rows.js');
        const { frame } = await import('/web/test/rows-enc.mjs');
        const dat = (f) => {
            const d = new Uint8Array(f.length + 2);
            d.set([10, 1]);
            d.set(f, 2);
            return d;
        };
        const box = document.createElement('div');
        document.body.append(box);
        const term = new window.Terminal({ cols: 40, rows: 5 });
        term.open(box);
        const rv = new RowsView({ term, el: box, send: () => {}, hooks: {} });
        const w = () => new Promise((r) => term.write('', r));
        const modes = () => ({ cursorKeys: term.modes.applicationCursorKeysMode, paste: term.modes.bracketedPasteMode, mouse: term.modes.mouseTrackingMode });
        rv.start(false, true);
        // Cursor keys and bracketed paste on, the mouse's presses in SGR.
        rv.data(dat(frame({ seq: 1, cols: 40, rows: 5, modes: 5, mouse: 2 | (3 << 3), lines: [{ y: 0, runs: [{ text: 'hello world' }] }] })));
        await w();
        const before = modes();
        // As term.js does as a stream of the same terminal opens again.
        term.reset();
        rv.start(false, true);
        await w();
        const reopened = modes();
        rv.data(dat(frame({ key: false, seq: 2, base: 1, cols: 40, rows: 5, modes: 5, mouse: 2 | (3 << 3), lines: [{ y: 1, runs: [{ text: 'again' }] }] })));
        await w();
        return { before, reopened, after: modes() };
    });
    note(JSON.stringify(res));
    const want = JSON.stringify({ cursorKeys: true, paste: true, mouse: 'vt200' });
    ok(JSON.stringify(res.before) === want, `before: ${JSON.stringify(res.before)}`);
    ok(JSON.stringify(res.reopened) === want, `opened again: ${JSON.stringify(res.reopened)}`);
    ok(JSON.stringify(res.after) === want, `after a frame: ${JSON.stringify(res.after)}`);
});

// A frame read and not drawn (a selection made from a find, a frame out of sight, a starved
// page), then one that moves rows: the rows moved are those drawn, not those last read.
t('a move after a frame read and not drawn shows the rows as read', KINDS, async ({ p, kind, note }) => {
    const id = await mount(p, { renderer: kind });
    await p.evaluate(async (id) => {
        const { frame } = await import('/web/test/rows-enc.mjs');
        const L = (a) => a.map((t, y) => ({ y, runs: [{ text: t }] }));
        window.__T.r[id].apply(frame({ seq: 1, cols: 20, rows: 5, lines: L(['one', 'two', 'three', 'four', 'five']) }));
    }, id);
    await settle(p, id);
    await p.evaluate(async (id) => {
        const { frame } = await import('/web/test/rows-enc.mjs');
        const r = window.__T.r[id];
        r.apply(frame({ key: false, seq: 2, base: 1, cols: 20, rows: 5, lines: [{ y: 2, runs: [{ text: 'XXXXXXXXXXXXXXX' }] }] }));
        r.sync();
        r.apply(frame({ key: false, seq: 3, base: 2, cols: 20, rows: 5, moves: [[1, 0, 4]], lines: [{ y: 4, runs: [{ text: 'six' }] }] }));
    }, id);
    await settle(p, id);
    const s = await shot(p, id);
    // Row 1 is the row of X's now: columns 8 to 14 are lit.
    let lit = 0;
    s.box(8, 1, 7, 1, (c) => (lit += bright(c) ? 1 : 0));
    note(`${s.g.kind}: ${lit} pixels lit`);
    ok(lit > 10, `row 1 shows the row drawn before, not the one read (${lit} pixels lit)`);
});

// The selection goes where xterm.js lets its own go: a key typed, a paste, the other screen
// shown; output over it keeps it, as there.
t('typing, a paste and the other screen end the selection, as in xterm.js', ['input'], async ({ p, note }) => {
    await p.goto(`${BASE}/www/input.html?csp=bench`);
    await p.waitForFunction(() => window.__I?.ready, null, { timeout: 30000 });
    const res = await p.evaluate(async () => {
        const { RowsView } = await import('/web/term-rows.js');
        const { frame } = await import('/web/test/rows-enc.mjs');
        const dat = (f) => {
            const d = new Uint8Array(f.length + 2);
            d.set([10, 1]);
            d.set(f, 2);
            return d;
        };
        const box = document.createElement('div');
        document.body.append(box);
        const term = new window.Terminal({ cols: 40, rows: 5 });
        term.open(box);
        const rv = new RowsView({ term, el: box, send: () => {}, hooks: {} });
        rv.start(false, false);
        let seq = 1;
        rv.data(dat(frame({ seq, cols: 40, rows: 5, lines: [{ y: 0, runs: [{ text: 'hello world' }] }] })));
        const sel = () => {
            rv.r.select(0, 0, 4, 0);
            return term.hasSelection();
        };
        const out = {};
        out.selected = sel();
        term.input('abc');
        out.typed = term.hasSelection();
        sel();
        term.paste('pasted');
        out.pasted = term.hasSelection();
        sel();
        seq++;
        rv.data(dat(frame({ key: false, seq, base: seq - 1, cols: 40, rows: 5, lines: [{ y: 0, runs: [{ text: 'hello there' }] }] })));
        out.output = term.hasSelection();
        seq++;
        rv.data(dat(frame({ key: false, seq, base: seq - 1, cols: 40, rows: 5, modes: 64, lines: [{ y: 0, runs: [{ text: 'other screen' }] }] })));
        out.alternate = term.hasSelection();
        // xterm.js, the same.
        const t2 = new window.Terminal({ cols: 40, rows: 5 });
        t2.open(box);
        await new Promise((r) => t2.write('hello world', r));
        t2.select(0, 0, 5);
        t2.input('abc');
        out.xtermTyped = t2.hasSelection();
        return out;
    });
    note(JSON.stringify(res));
    ok(res.selected, 'nothing selected');
    ok(res.typed === res.xtermTyped && !res.typed, `typing kept the selection: ${JSON.stringify(res)}`);
    ok(!res.pasted, 'a paste kept the selection');
    ok(res.output, 'output over the row ended the selection');
    ok(!res.alternate, 'the other screen kept the selection');
});

// The wheel, event by event, held to xterm.js's: a report or a cursor key an event only once
// the steps gathered come to a line, a trackpad's small steps at a third, nothing sideways or
// with Shift, lines and pages as they are. The steps left over carry on, as xterm.js's do.
t('the wheel sends what xterm.js sends, its small steps gathered as xterm.js gathers them', ['input'], async ({ p, note }) => {
    await p.goto(`${BASE}/www/input.html?csp=bench`);
    await p.waitForFunction(() => window.__I?.ready, null, { timeout: 30000 });
    const OFF = '\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1015l\x1b[?1006l\x1b[?1049l\x1b[?1l';
    const SCREENS = [
        ['mouse read', 0, 2 | (3 << 3), '\x1b[?1000h\x1b[?1006h'],
        ['mouse read, bytes', 64, 3, '\x1b[?1049h\x1b[?1002h'],
        ['presses only, alternate screen', 64 | 16, 1, '\x1b[?1049h\x1b[?9h'],
        ['alternate screen', 64 | 16, 0, '\x1b[?1049h'],
        ['alternate screen, application keys', 64 | 16 | 1, 0, '\x1b[?1049h\x1b[?1h'],
        ['primary screen', 0, 0, ''],
    ];
    const ev = (n, init) => Array.from({ length: n }, () => ({ deltaY: 0, ...init }));
    const WHEELS = [
        ['sideways', ev(10, { deltaX: 20 })],
        ['trackpad 30 x 2 px', ev(30, { deltaY: 2 })],
        ['trackpad 30 x -7 px', ev(30, { deltaY: -7 })],
        ['one notch of 100 px', ev(1, { deltaY: 100 })],
        ['three notches of -120 px', ev(3, { deltaY: -120 })],
        ['Shift', ev(5, { deltaY: 100, shiftKey: true })],
        ['Ctrl, small steps', ev(10, { deltaY: 3, ctrlKey: true })],
        ['Alt, small steps', ev(10, { deltaY: -3, altKey: true })],
        ['lines', ev(4, { deltaY: 3, deltaMode: 1 })],
        ['a third of a line', ev(4, { deltaY: 0.3, deltaMode: 1 })],
        ['a page', ev(2, { deltaY: -1, deltaMode: 2 })],
        ['pixels after lines', [...ev(1, { deltaY: 1, deltaMode: 1 }), ...ev(12, { deltaY: 4 })]],
    ];
    const keys = (b) => (String.fromCharCode(...b).match(/\x1b/g) ?? []).length;
    const diffs = [];
    let cases = 0;
    for (const [sname, modes, mouse, seqs] of SCREENS) {
        await p.evaluate(([m, mo, s]) => window.__I.set(m, mo, s), [modes, mouse, OFF + seqs]);
        // The rows' cells, which a report's cell is read from, are the frame's once it is drawn.
        await p.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))));
        for (const [wname, evs] of WHEELS) {
            const o = await p.evaluate((evs) => {
                for (const e of evs) window.__I.mouse('wheel', 2, 2, e);
                return window.__I.take();
            }, evs);
            cases++;
            if (JSON.stringify(o.ref) !== JSON.stringify(o.rows)) diffs.push(`${sname}, ${wname}: xterm ${keys(o.ref)} ${JSON.stringify(String.fromCharCode(...o.ref).slice(0, 24))}, rows ${keys(o.rows)} ${JSON.stringify(String.fromCharCode(...o.rows).slice(0, 24))}`);
        }
    }
    note(`${cases} cases, ${diffs.length} differ`);
    ok(diffs.length === 0, diffs.slice(0, 8).join('\n     '));
});

// A link opens as on xterm.js: on the release over the link pressed, not on the press, and
// over a program that reads the mouse too, which is sent nothing of a press the link takes.
t('a link opens on its release over the same link, and over a program that reads the mouse', ['input'], async ({ p, note }) => {
    await p.goto(`${BASE}/www/input.html?csp=bench`);
    await p.waitForFunction(() => window.__I?.ready, null, { timeout: 30000 });
    const g = await p.evaluate(async () => {
        const { RowsView } = await import('/web/term-rows.js');
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;left:0;top:0;width:600px;height:200px';
        document.body.append(box);
        const term = new window.Terminal({ cols: 40, rows: 5, fontFamily: 'monospace', fontSize: 14 });
        term.open(box);
        const L = (window.__L = { opened: [], sent: [] });
        const rv = new RowsView({
            term, el: box,
            send: (tag, b) => tag === 0 && L.sent.push(String.fromCharCode(...b)),
            hooks: { links: { takes: (e) => e.ctrlKey, activate: (e, uri) => (e.ctrlKey || e.metaKey) && L.opened.push(uri), hover() {}, leave() {} } },
        });
        rv.start(false);
        const { frame } = await import('/web/test/rows-enc.mjs');
        let seq = 0;
        L.show = async (mouse) => {
            const f = frame({ seq: ++seq, cols: 40, rows: 5, mouse, links: ['https://a.example/', 'https://b.example/'],
                lines: [{ y: 1, runs: [{ link: 1, text: 'aaaaaaaa' }, { text: '  ' }, { link: 2, text: 'bbbbbbbb' }] }] });
            const dat = new Uint8Array(f.length + 2);
            dat.set([10, 1]);
            dat.set(f, 2);
            rv.data(dat);
            await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        };
        await L.show(0);
        const b = rv.r.root.getBoundingClientRect();
        return { left: b.left, top: b.top, cw: b.width / 40, ch: b.height / 5 };
    });
    const at = (x, y) => [g.left + (x + 0.5) * g.cw, g.top + (y + 0.5) * g.ch];
    const L = () => p.evaluate(() => ({ opened: window.__L.opened.slice(), sent: window.__L.sent.slice() }));
    const click = async (from, to) => {
        await p.mouse.move(...at(...from));
        await p.keyboard.down('Control');
        await p.mouse.down();
        const pressed = (await L()).opened.length;
        await p.mouse.move(...at(...to), { steps: 3 });
        await p.mouse.up();
        await p.keyboard.up('Control');
        return pressed;
    };
    for (const [name, mouse] of [['no mouse', 0], ['a program reads the mouse', 2 | (3 << 3)]]) {
        await p.evaluate((m) => window.__L.show(m), mouse);
        await p.evaluate(() => { window.__L.opened.length = 0; window.__L.sent.length = 0; });
        const pressed = await click([2, 1], [5, 1]);
        const one = await L();
        ok(pressed === 0, `${name}: opened on the press`);
        ok(JSON.stringify(one.opened) === '["https://a.example/"]', `${name}: pressed and let go on the link, opened ${JSON.stringify(one.opened)}`);
        await click([2, 1], [13, 1]);
        ok((await L()).opened.length === 1, `${name}: let go over another link, and it opened`);
        await click([2, 1], [30, 3]);
        ok((await L()).opened.length === 1, `${name}: let go off the link, and it opened`);
        ok((await L()).sent.length === 0, `${name}: the program was sent a link's press: ${JSON.stringify((await L()).sent)}`);
        await click([30, 3], [30, 3]);
        const sent = (await L()).sent.join('');
        ok(sent === (mouse ? '\x1b[<16;31;4M\x1b[<16;31;4m' : ''), `${name}: a click off a link sent ${JSON.stringify(sent)}`);
        note(`${name}: ${JSON.stringify((await L()).opened)}`);
    }
});

// What a machine sends the page holds only as asked and to a bound, and the page never throws
// on it (term.js returns a DAT's credit after the rows took it).
t('what a machine sends is held only as asked and to a bound, and never throws', ['input'], async ({ p, note }) => {
    await p.goto(`${BASE}/www/input.html?csp=bench`);
    await p.waitForFunction(() => window.__I?.ready, null, { timeout: 30000 });
    const r = await p.evaluate(async () => {
        const { RowsView } = await import('/web/term-rows.js');
        const box = document.createElement('div');
        document.body.append(box);
        const term = new window.Terminal({ cols: 40, rows: 5 });
        term.open(box);
        const writes = [];
        const write = term.write.bind(term);
        term.write = (s, cb) => (writes.push(typeof s === 'string' ? s.length : s.byteLength), write(s, cb));
        const shown = [], sent = [];
        const rv = new RowsView({ term, el: box, send: (tag, b) => sent.push([tag, ...b]), hooks: { findShow: (s) => shown.push(s) } });
        rv.start(false);
        const out = { threw: [] };
        const take = (what, d) => {
            try {
                if (rv.data(d) !== true) out.threw.push(`${what}: not taken`);
            } catch (e) {
                out.threw.push(`${what}: ${e.name}: ${e.message}`);
            }
        };
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
        // Copies too long to take, ten every 20 ms for two seconds: never 50 ms without one.
        for (let i = 0; i < 100; i++) {
            for (let k = 0; k < 10; k++) take('a copy too long', Uint8Array.of(12, 3));
            await sleep(20);
        }
        out.writesDuring = writes.length;
        out.longestWrite = Math.max(0, ...writes);
        // A copy whose bytes are not UTF-8, then one that is.
        take('a copy not UTF-8', Uint8Array.of(12, 1, 0xff, 0xfe));
        take('a copy', Uint8Array.of(12, 1, 0x68, 0x69));
        await sleep(100);
        out.copyWritten = writes.length > out.writesDuring;
        // An answer's pieces nobody asked for, 64 MiB of them, never a last one; then a find,
        // and its answer of one hit.
        const uv = (o, x) => {
            for (; x >= 0x80; x = Math.floor(x / 0x80)) o.push((x % 0x80) | 0x80);
            o.push(x);
        };
        const found = (id, more, hits, last = true) => {
            const o = [6, last ? 1 : 0, 1, 2];
            uv(o, id);
            o.push(1, 0, 0, 0, 0, 0, 0, 0);
            uv(o, 0);
            o.push(0);
            uv(o, 0);
            uv(o, 100000);
            o.push(more ? 1 : 0);
            uv(o, hits.length);
            for (const h of hits) {
                uv(o, h);
                uv(o, 0);
                uv(o, h);
                uv(o, 1);
            }
            return Uint8Array.from(o);
        };
        const piece = new Uint8Array(32768);
        piece[0] = 6;
        for (let i = 0; i < 2048; i++) take('a piece nobody asked for', piece);
        rv.searcher.findNext('needle');
        take('a find\'s answer', found(rv.findId, false, [500]));
        out.afterUnasked = shown.at(-1)?.resultCount ?? null;
        // A find whose machine says there are more hits, and more, past any bound.
        rv.searcher.clearDecorations();
        rv.searcher.findNext('other');
        const id = rv.findId;
        for (let i = 0; i < 20; i++) take('hits', found(id, true, Array.from({ length: 512 }, (_, k) => 90000 - i * 512 - k)));
        out.hits = shown.at(-1)?.resultCount ?? null;
        out.stopped = sent.filter(([tag, , kind, ask]) => tag === 6 && kind === 3 && ask === id).length;
        try {
            rv.flush();
        } catch (e) {
            out.threw.push(`flush: ${e.name}: ${e.message}`);
        }
        return out;
    });
    note(JSON.stringify(r));
    ok(r.threw.length === 0, r.threw.slice(0, 3).join('; '));
    ok(r.writesDuring > 0, 'copies held for as long as more came');
    ok(r.longestWrite < 1 << 20, `${r.longestWrite} characters written at once`);
    ok(r.copyWritten, 'the copy after one not UTF-8 never came');
    ok(r.afterUnasked === 1, `the find after pieces nobody asked for: ${r.afterUnasked} hits`);
    ok(r.hits !== null && r.hits <= 1000, `${r.hits} hits kept`);
    ok(r.stopped >= 1, 'the machine was not told to stop the find');
});

// The page's words as a stream ends ('[session ended]', '[disconnected]'), where xterm.js puts
// them: over the rows when they are drawn, for an owner and for a guest, the screen as xterm.js
// shows it after the same output and the same words.
t('the words as a stream ends are shown over the rows, where xterm.js shows them', ['input'], async ({ p, note }) => {
    await p.goto(`${BASE}/www/input.html?csp=bench`);
    await p.waitForFunction(() => window.__I?.ready, null, { timeout: 30000 });
    const CASES = [
        ['an owner, the cursor at the bottom', false, ['$ ls', 'a  b  c', '$ make', 'done', '$ '], { x: 2, y: 4 }, '\r\n[session ended]\r\n'],
        ['a guest, the cursor mid-screen', true, ['lem-rt view', '$ ', '', '', ''], { x: 2, y: 1 }, '\r\n[session ended]\r\n'],
        ['disconnected, over a long row', false, ['0123456789012345678901234567890123456789', 'x', '', '', ''], { x: 1, y: 1 }, '\r\n[disconnected]\r\n'],
        ['a narrow screen', false, ['$ ', '', '', '', ''], { x: 2, y: 0 }, '\r\n[session ended]\r\n', 10],
        ['before any frame', false, null, null, '\r\n[session ended]\r\n'],
    ];
    const diffs = [];
    for (const [name, view, text, cursor, words, cols = 40] of CASES) {
        const r = await p.evaluate(async ([view, text, cursor, words, cols]) => {
            const { RowsView } = await import('/web/term-rows.js');
            const { frame } = await import('/web/test/rows-enc.mjs');
            // In sight, over the page's own terminals: one out of sight draws nothing until shown.
            const make = () => {
                const box = document.createElement('div');
                box.style.cssText = 'position:fixed;left:0;top:0;width:600px;height:200px;z-index:10;background:#000';
                document.body.append(box);
                const t = new window.Terminal({ cols, rows: 5 });
                t.open(box);
                return t;
            };
            const ref = make(), term = make();
            const rv = new RowsView({ term, el: term.element.parentElement, send: () => {}, hooks: {} });
            rv.start(view);
            if (text !== null) {
                const f = frame({ cols, rows: 5, cursor: { ...cursor, flags: 5, shape: 1 }, lines: text.map((t, y) => ({ y, runs: [{ text: t }] })).filter((l) => l.runs[0].text !== '') });
                const dat = new Uint8Array(f.length + 2);
                dat.set([10, 1]);
                dat.set(f, 2);
                rv.data(dat);
                // The same screen in xterm.js: the rows, then the cursor where the frame has it.
                await new Promise((res) => ref.write(text.map((t, y) => `\x1b[${y + 1};1H${t}`).join('') + `\x1b[${cursor.y + 1};${cursor.x + 1}H`, res));
            }
            rv.note(words);
            await new Promise((res) => ref.write(words, res));
            // The screen reader's text, which the runtime's specs read, follows the draw by 250 ms.
            await new Promise((res) => setTimeout(res, 500));
            const b = ref.buffer.active;
            const want = [];
            for (let y = 0; y < 5; y++) want.push(b.getLine(b.viewportY + y).translateToString(true).replace(/\s+$/, ''));
            const got = [...rv.r.root.querySelector('[role=document]').children].map((e) => (e.textContent ?? '').replace(/\s+$/, ''));
            const out = { want, got, wantCursor: [b.cursorX, b.cursorY], gotCursor: [rv.r.view.cursor.x, rv.r.view.cursor.y], ask: rv.ask(), after: null };
            // A stream opened again builds on the machine's last frame, and its first frame is
            // read onto the machine's rows: the words go with it.
            if (text !== null) {
                const f = frame({ key: false, seq: 2, base: 1, cols, rows: 5, cursor: { ...cursor, flags: 5, shape: 1 }, lines: [{ y: 0, runs: [{ text: 'next' }] }] });
                const dat = new Uint8Array(f.length + 2);
                dat.set([10, 1]);
                dat.set(f, 2);
                rv.data(dat);
                await new Promise((res) => setTimeout(res, 500));
                out.after = [...rv.r.root.querySelector('[role=document]').children].map((e) => (e.textContent ?? '').replace(/\s+$/, ''));
                out.machine = ['next', ...text.slice(1)].map((t) => t.replace(/\s+$/, ''));
            }
            rv.stop();
            for (const t of [ref, term]) {
                const box = t.element.parentElement;
                t.dispose();
                box.remove();
            }
            return out;
        }, [view, text, cursor, words, cols]);
        if (JSON.stringify(r.want) !== JSON.stringify(r.got)) diffs.push(`${name}: xterm ${JSON.stringify(r.want)}, rows ${JSON.stringify(r.got)}`);
        if (JSON.stringify(r.wantCursor) !== JSON.stringify(r.gotCursor)) diffs.push(`${name}: cursor xterm ${r.wantCursor}, rows ${r.gotCursor}`);
        if (text !== null && r.ask.from?.seq !== 1) diffs.push(`${name}: a stream opened again asks ${JSON.stringify(r.ask)}, not from the machine's frame`);
        if (r.after !== null && JSON.stringify(r.after) !== JSON.stringify(r.machine)) diffs.push(`${name}: the next frame shows ${JSON.stringify(r.after)}, not ${JSON.stringify(r.machine)}`);
        note(`${name}: ${JSON.stringify(r.got)}`);
    }
    ok(diffs.length === 0, diffs.join('\n     '));
});

// A stream cut short leaves nothing behind that the next one trips over: the words written
// before any frame are not taken for the machine's frame, rows kept aside go with their
// renderer, and half a copy is not put in front of the next.
t('a stream cut short leaves nothing the next one trips over', ['input'], async ({ p, note }) => {
    await p.goto(`${BASE}/www/input.html?csp=bench`);
    await p.waitForFunction(() => window.__I?.ready, null, { timeout: 30000 });
    const res = await p.evaluate(async () => {
        const { RowsView } = await import('/web/term-rows.js');
        const { frame } = await import('/web/test/rows-enc.mjs');
        const dat = (tag, f, flags = 1) => {
            const d = new Uint8Array(f.length + 2);
            d.set([tag, flags]);
            d.set(f, 2);
            return d;
        };
        const first = (epoch) => dat(10, frame({ ...(epoch ? { epoch } : {}), seq: 1, cols: 40, rows: 5, lines: [{ y: 0, runs: [{ text: 'hello' }] }] }));
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;left:0;top:0;width:600px;height:200px;z-index:10;background:#000';
        document.body.append(box);
        const term = new window.Terminal({ cols: 40, rows: 5 });
        term.open(box);
        const copied = [];
        term.parser.registerOscHandler(52, (s) => {
            copied.push(atob(s.slice(s.indexOf(';') + 1)));
            return true;
        });
        const sent = [];
        let refused = 0;
        const rv = new RowsView({ term, el: box, send: (tag) => sent.push(tag), hooks: { fallback: () => refused++ } });
        const out = {};
        rv.start(false);
        rv.note('\r\n[session ended]\r\n');
        await wait(300);
        out.asks = rv.ask();
        rv.start(false);
        sent.length = 0;
        rv.data(first());
        await wait(300);
        out.acked = sent.filter((t) => t === 11).length;
        // Ended again, then a stream without frames, then one with them.
        rv.note('\r\n[session ended]\r\n');
        rv.stop();
        rv.start(false);
        out.asksAnew = rv.ask();
        rv.data(first());
        await wait(300);
        out.refused = refused;
        // Half a copy, the stream cut, a whole one.
        const te = new TextEncoder();
        rv.data(dat(12, te.encode('cut '), 0));
        rv.start(false);
        rv.data(dat(12, te.encode('whole')));
        await wait(300);
        out.copied = copied;
        rv.stop();
        term.dispose();
        box.remove();
        return out;
    });
    note(JSON.stringify(res));
    ok(res.asks.from === undefined, `asks from a frame the machine never sent: ${JSON.stringify(res.asks)}`);
    ok(res.acked === 1, `the machine's first frame was acked ${res.acked} times`);
    ok(res.asksAnew.from === undefined, `a new renderer asks from the old one's frame: ${JSON.stringify(res.asksAnew)}`);
    ok(res.refused === 0, 'the first frame of a later stream was refused');
    ok(JSON.stringify(res.copied) === '["whole"]', `copied: ${JSON.stringify(res.copied)}`);
});

async function runTests(browsers, filter) {
    const results = [];
    for (const bname of browsers) {
        const browser = await ENGINES[bname].launch(launchOpts(bname));
        for (const test of TESTS) {
            if (filter && !test.name.includes(filter)) continue;
            for (const kind of test.kinds) {
                for (const dpr of test.name.startsWith('a screen of more glyphs') ? [3] : test.name.startsWith('box drawing') || test.name.startsWith('left to choose') ? [1, 2] : [1]) {
                    const label = `${bname} ${kind}${dpr > 1 ? ` dpr${dpr}` : ''}: ${test.name}`;
                    const notes = [];
                    const { ctx, p, logs } = await newPage(browser, { dpr });
                    const t0 = Date.now();
                    let err = null;
                    try {
                        await Promise.race([
                            test.fn({ p, kind, bname, dpr, note: (s) => notes.push(s) }),
                            new Promise((_, rej) => setTimeout(() => rej(new Error('timed out after 90 s')), 90000)),
                        ]);
                        const st = await p.evaluate(() => (window.__T ? { errors: window.__T.errors, csp: window.__T.csp } : { errors: window.__I?.errors ?? [], csp: [] }));
                        ok(st.errors.length === 0, `page errors: ${st.errors.join('; ')}`);
                        ok(st.csp.length === 0, `policy violations: ${st.csp.join('; ')}`);
                    } catch (e) {
                        err = String(e?.message ?? e).slice(0, 600);
                    }
                    await ctx.close();
                    results.push({ label, ok: err === null, err, notes, ms: Date.now() - t0, logs: logs.slice(0, 5) });
                    console.log(`${err === null ? 'ok  ' : 'FAIL'} ${label}${notes.length ? ` [${notes.join('; ')}]` : ''}${err ? `\n     ${err}${logs.length ? `\n     ${logs.slice(0, 3).join(' | ')}` : ''}` : ''}`);
                }
            }
        }
        await browser.close();
    }
    writeFileSync(`${OUT}/test-results.json`, JSON.stringify(results, null, 1));
    const failed = results.filter((r) => !r.ok).length;
    console.log(`${results.length - failed} passed, ${failed} failed`);
    return failed === 0;
}

// ---- bench ----

// Proportional set size of every process under this one (the browser's).
function pssKiB() {
    const kids = new Map();
    for (const d of readdirSync('/proc')) {
        if (!/^\d+$/.test(d)) continue;
        try {
            const st = readFileSync(`/proc/${d}/stat`, 'utf8');
            const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
            if (!kids.has(ppid)) kids.set(ppid, []);
            kids.get(ppid).push(Number(d));
        } catch {}
    }
    let sum = 0;
    const walk = (pid) => {
        for (const c of kids.get(pid) ?? []) {
            try {
                const m = /Pss:\s+(\d+) kB/.exec(readFileSync(`/proc/${c}/smaps_rollup`, 'utf8'));
                if (m) sum += Number(m[1]);
            } catch {}
            walk(c);
        }
    };
    walk(process.pid);
    return sum;
}

// The pixel ratio and size the bench runs at: set by benchAll's plan.
const AT = { dpr: 1, phone: false };

async function benchPage(browser, r, extra = '') {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: AT.dpr });
    if (AT.phone) extra += '&phone&cols=45&rows=40';
    const page = await ctx.newPage();
    const logs = [];
    page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`));
    await page.goto(`${BASE}/www/bench.html?csp=bench&r=${r}${extra}`);
    await page.waitForFunction(() => window.__H?.ready || window.__H?.failed, null, { timeout: 60000 });
    const failed = await page.evaluate(() => (window.__H.failed ? window.__H.errors : null));
    if (failed) throw new Error(`${r}: ${failed.join('; ')} ${logs.join(' | ')}`);
    return { ctx, page };
}

async function cdp(page, bname) {
    if (bname !== 'chromium') return null;
    const s = await page.context().newCDPSession(page);
    await s.send('Performance.enable');
    return async () => {
        const { metrics } = await s.send('Performance.getMetrics');
        return Object.fromEntries(metrics.filter((m) => /Duration|LayoutCount|JSHeapUsedSize/.test(m.name)).map((m) => [m.name, m.value]));
    };
}
const mdiff = (a, b) => (a && b ? Object.fromEntries(Object.keys(b).map((k) => [k, +(b[k] - (a[k] ?? 0)).toFixed(4)])) : null);

async function section(out, name, fn) {
    const la = loadavg();
    const t0 = Date.now();
    try {
        out[name] = await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('timed out after 180 s')), 180000))]);
    } catch (e) {
        out[name] = { error: String(e?.message ?? e).slice(0, 1000) };
    }
    if (out[name] && typeof out[name] === 'object') out[name].load = [la, loadavg()];
    process.stderr.write(`  ${name} ${Date.now() - t0} ms\n`);
}

async function bench(bname, r, sections) {
    const engine = ENGINES[bname];
    const out = { renderer: r, browser: bname, dpr: AT.dpr, phone: AT.phone };
    const want = (s) => sections.includes(s);
    let browser = await engine.launch(launchOpts(bname));
    out.version = browser.version();
    if (want('throughput')) {
        for (const c of ['flood', 'mixed', 'styled', 'cjk']) {
            await section(out, `tp_${c}`, async () => {
                const { ctx, page } = await benchPage(browser, r);
                const get = await cdp(page, bname);
                await page.evaluate((c) => window.__B.preload(c), c);
                const m0 = await get?.();
                const res = await page.evaluate((c) => window.__B.throughput(c), c);
                res.cdp = mdiff(m0, await get?.());
                res.kind = await page.evaluate(() => window.__B.kind());
                await ctx.close();
                return res;
            });
        }
    }
    if (want('echo')) {
        await section(out, 'echo', async () => {
            const { ctx, page } = await benchPage(browser, r);
            await page.evaluate(() => window.__B.preload('echo'));
            const res = await page.evaluate(() => window.__B.echo(60));
            await ctx.close();
            return { samples: res };
        });
    }
    // redraw, apps or edit, each at 60 updates a second; with @n, on n terminals of a page.
    for (const sec of sections) {
        const mm = /^(redraw|apps|edit)(?:@(\d+))?$/.exec(sec);
        if (!mm) continue;
        const rec = mm[1], n = Number(mm[2] ?? 1);
        await section(out, sec, async () => {
            const { ctx, page } = await benchPage(browser, r, n > 1 ? `&n=${n}` : '');
            const get = await cdp(page, bname);
            await page.evaluate((n) => window.__B.preload(n), rec);
            const m0 = await get?.();
            const res = await page.evaluate((n) => window.__B.redraw(3, n), rec);
            res.cdp = mdiff(m0, await get?.());
            res.kind = await page.evaluate(() => window.__B.kind());
            await ctx.close();
            return res;
        });
    }
    if (want('idle')) {
        await section(out, 'idle', async () => {
            const { ctx, page } = await benchPage(browser, r, '&first&count');
            const visible = await page.evaluate(() => window.__B.idle(3000, false));
            const hidden = await page.evaluate(() => window.__B.idle(3000, true));
            await ctx.close();
            return { visible, hidden };
        });
    }
    await browser.close();
    // memory, or memory@1,10,50: the terminals of a page to measure with.
    const memAt = sections.find((x) => x.startsWith('memory@'));
    if (want('memory') || memAt) {
        for (const n of memAt ? memAt.slice(7).split('+').map(Number) : [1, 8]) {
            await section(out, `memory_${n}`, async () => {
                browser = await engine.launch(launchOpts(bname));
                const base = pssKiB();
                const tOpen = Date.now();
                const { ctx, page } = await benchPage(browser, r, `&n=${n}`);
                const openMs = Date.now() - tOpen;
                const gc = async () => {
                    await page.evaluate(() => window.gc?.());
                    await new Promise((res) => setTimeout(res, 500));
                };
                await gc();
                const empty = { pss: pssKiB(), page: await page.evaluate(() => window.__B.memory()) };
                const tLoad = Date.now();
                await page.evaluate(() => window.__B.load('lines10k'));
                const loadMs = Date.now() - tLoad;
                await page.evaluate(() => window.__B.dropCache());
                await gc();
                await new Promise((res) => setTimeout(res, 1000));
                const full = { pss: pssKiB(), page: await page.evaluate(() => window.__B.memory()) };
                await ctx.close();
                await browser.close();
                const kinds = (full.page.info ?? []).reduce((m, x) => ({ ...m, [x.kind ?? 'xterm']: (m[x.kind ?? 'xterm'] ?? 0) + 1 }), {});
                return { openMs, loadMs, kinds, browserOnlyPssKiB: base, emptyPssKiB: empty.pss, fullPssKiB: full.pss, deltaPssKiB: full.pss - empty.pss, jsHeap: [empty.page.jsHeap, full.page.jsHeap], ua: [empty.page.uaBytes, full.page.uaBytes], info: full.page.info };
            });
        }
    }
    return out;
}

// ---- bench, every run, and its summary ----

const med = (a) => {
    const b = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
    if (b.length === 0) return NaN;
    return b.length % 2 ? b[(b.length - 1) / 2] : (b[b.length / 2 - 1] + b[b.length / 2]) / 2;
};
const fmt = (a, d = 1) => {
    const b = a.filter((x) => Number.isFinite(x));
    if (b.length === 0) return '-';
    return b.length > 1 ? `${med(b).toFixed(d)} (${Math.min(...b).toFixed(d)}–${Math.max(...b).toFixed(d)})` : med(b).toFixed(d);
};

function summarize(all) {
    // all: [{run, browser, result}]
    const rows = new Map();
    const loads = [];
    for (const { run, result } of all) {
        loads.push(`run ${run}: ${result.load.join(' ')} → ${result.loadEnd.join(' ')}`);
        for (const r of result.runs) {
            const key = `${r.browser} ${r.phone ? '45x40' : '167x46'} @${r.dpr} ${r.renderer}`;
            if (!rows.has(key)) rows.set(key, []);
            rows.get(key).push(r);
        }
    }
    const lines = ['| browser, size, ratio, renderer (drawn with) | flood MB/s | mixed | styled | cjk | whole screen: script ms | frame ms | CDP task ms | updates drawn of 180 | key: drawn ms | key: next frame ms | idle rAF/3 s | memory 1 / 8 (MB PSS) |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|'];
    const json = {};
    for (const [key, rs] of rows) {
        const tp = (c) => rs.map((r) => r[`tp_${c}`]?.mbps);
        const rd = rs.map((r) => r.redraw);
        const echo = (i) => rs.map((r) => med((r.echo?.samples ?? []).map((x) => x[i])));
        const kind = rs.map((r) => r.redraw?.kind ?? r.tp_flood?.kind).find(Boolean) ?? '?';
        const task = rd.map((x) => (x?.cdp ? (x.cdp.TaskDuration * 1000) / x.updates : NaN));
        const mem = (n) => rs.map((r) => (r[`memory_${n}`]?.fullPssKiB - r[`memory_${n}`]?.browserOnlyPssKiB) / 1024);
        const o = {
            flood: tp('flood'), mixed: tp('mixed'), styled: tp('styled'), cjk: tp('cjk'),
            script: rd.map((x) => x?.scriptPerUpdate), frame: rd.map((x) => x?.framePerUpdate), task,
            presented: rd.map((x) => x?.presented), drawn: rd.map((x) => (x ? (x.draws * 180) / x.updates : NaN)), updates: rd.map((x) => x?.updates),
            keyDrawn: echo(0), keyFrame: echo(1), idleRaf: rs.map((r) => r.idle?.visible?.raf), idleHiddenRaf: rs.map((r) => r.idle?.hidden?.raf),
            idleBusy: rs.map((r) => r.idle?.visible?.busy), mem1: mem(1), mem8: mem(8),
            errors: rs.flatMap((r) => Object.entries(r).filter(([, v]) => v?.error).map(([k, v]) => `${k}: ${v.error.slice(0, 160)}`)),
        };
        json[key] = { kind, ...o };
        lines.push(`| ${key} (${kind}) | ${fmt(o.flood)} | ${fmt(o.mixed)} | ${fmt(o.styled)} | ${fmt(o.cjk)} | ${fmt(o.script, 2)} | ${fmt(o.frame, 2)} | ${fmt(o.task, 2)} | ${fmt(o.drawn, 0)} | ${fmt(o.keyDrawn, 2)} | ${fmt(o.keyFrame, 1)} | ${fmt(o.idleRaf, 0)} | ${fmt(o.mem1, 0)} / ${fmt(o.mem8, 0)} |`);
    }
    return { md: `${lines.join('\n')}\n\nMedian of the runs (lowest–highest). Load average (1, 5, 15 min) at start and end:\n${loads.map((l) => `- ${l}`).join('\n')}\n`, json };
}

// PLAN is what benchall measures, each line run once a run: browsers,
// pixel ratios, the desktop's size or a phone's, renderers, sections.
const ALL = 'xterm-dom,rows-webgl,rows-dom,rows-canvas';
const PLAN = [
    { browsers: ['chromium', 'webkit'], dpr: 1, phone: false, renderers: `xterm-webgl,${ALL}`, sections: 'throughput,echo,redraw,idle,memory' },
    { browsers: ['firefox'], dpr: 1, phone: false, renderers: 'xterm-dom,rows-webgl,rows-dom', sections: 'throughput,echo,redraw,idle' },
    { browsers: ['chromium', 'webkit'], dpr: 2, phone: false, renderers: ALL, sections: 'echo,redraw' },
    { browsers: ['chromium', 'webkit'], dpr: 3, phone: false, renderers: ALL, sections: 'echo,redraw' },
    { browsers: ['chromium', 'webkit'], dpr: 2, phone: true, renderers: ALL, sections: 'echo,redraw' },
    { browsers: ['chromium', 'webkit'], dpr: 3, phone: true, renderers: ALL, sections: 'echo,redraw' },
];

async function benchAll(runs, only, onlyBrowsers, onlyRenderers, onlySections) {
    mkdirSync(`${OUT}/bench`, { recursive: true });
    const all = [];
    for (let run = 1; run <= runs; run++) {
        PLAN.forEach((step, si) => {
            step.si = si;
        });
        for (const step of PLAN) {
            if (only && !only.includes(String(step.si))) continue;
            for (const bname of step.browsers) {
                if (onlyBrowsers && !onlyBrowsers.includes(bname)) continue;
                Object.assign(AT, { dpr: step.dpr, phone: step.phone });
                const result = { load: loadavg(), cores: readFileSync('/proc/cpuinfo', 'utf8').split('\n').filter((l) => l.startsWith('processor')).length, runs: [] };
                // The renderers in another order each run, so none always goes first.
                const rs = step.renderers.split(',').filter((r) => !onlyRenderers || onlyRenderers.includes(r));
                for (let k = 0; k < rs.length; k++) {
                    const r = rs[(k + run - 1) % rs.length];
                    process.stderr.write(`run ${run} ${bname} @${step.dpr}${step.phone ? ' phone' : ''} ${r}\n`);
                    result.runs.push(await bench(bname, r, onlySections ?? step.sections.split(',')));
                }
                result.loadEnd = loadavg();
                writeFileSync(`${OUT}/bench/${bname}-${step.si}-run${run}.json`, JSON.stringify(result, null, 1));
                all.push({ run, browser: bname, result });
            }
        }
    }
    const { md, json } = summarize(all);
    writeFileSync(`${OUT}/bench/summary.md`, md);
    writeFileSync(`${OUT}/bench/summary.json`, JSON.stringify(json, null, 1));
    console.log(md);
}

const [cmd, ...args] = process.argv.slice(2);
// The child that measures decoding serves nothing: its parent holds the port.
const srv = cmd === 'decode-in' ? null : await serve(8080);
let good = true;
if (cmd === 'unit') {
    const r = spawnSync('node', ['--test', `${WEB}/test/draw-cells.test.mjs`, `${WEB}/test/rows.test.mjs`, `${WEB}/test/rows-history.test.mjs`], { stdio: 'inherit' });
    good = r.status === 0;
} else if (cmd === 'cells') {
    good = await cells();
} else if (cmd === 'compare') {
    // compare <browser> <recording>: the last screen of the rows and of xterm.js, cell by cell.
    const [bname, name] = args;
    const browser = await ENGINES[bname].launch(launchOpts(bname));
    const screens = {};
    for (const r of ['xterm-dom', 'rows-dom']) {
        const { ctx, page } = await benchPage(browser, r, '');
        await page.evaluate((n) => window.__B.load(n), name);
        screens[r] = await page.evaluate(() => window.__B.screen());
        screens[`${r} text`] = await page.evaluate(() => window.__B.text());
        await ctx.close();
    }
    await browser.close();
    // A blank is a blank, written or not.
    const norm = (sc) => sc.map((row) => row.map(([t, w]) => [t === ' ' ? '' : t, w]));
    const a = norm(screens['xterm-dom']), b = norm(screens['rows-dom']);
    let rowsDiffer = 0;
    for (let y = 0; y < Math.max(a.length, b.length); y++) {
        const ra = a[y] ?? [], rb = b[y] ?? [];
        const sa = JSON.stringify(ra), sb = JSON.stringify(rb);
        if (sa === sb) continue;
        rowsDiffer++;
        // The first cell that differs, and those around it.
        let i = 0;
        while (i < Math.min(ra.length, rb.length) && JSON.stringify(ra[i]) === JSON.stringify(rb[i])) i++;
        const cp = (s) => [...(s ?? '')].map((ch) => ch.codePointAt(0).toString(16)).join('+');
        console.log(`row ${y}: cell ${i}: xterm ${JSON.stringify(ra.slice(i, i + 3).map(([t, w]) => [cp(t), w]))} rows ${JSON.stringify(rb.slice(i, i + 3).map(([t, w]) => [cp(t), w]))}; cells ${ra.length} / ${rb.length}`);
    }
    console.log(`${rowsDiffer} rows differ`);
    const ta = screens['xterm-dom text'], tb = screens['rows-dom text'];
    const cps = (s) => [...s].map((ch) => ch.codePointAt(0).toString(16)).join(' ');
    let textDiffer = 0;
    for (let y = 0; y < Math.max(ta.length, tb.length); y++) {
        if (ta[y] === tb[y]) continue;
        textDiffer++;
        let i = 0;
        while (i < Math.min(ta[y].length, tb[y].length) && ta[y][i] === tb[y][i]) i++;
        console.log(`text row ${y} at ${i}: xterm [${cps(ta[y].slice(i, i + 6))}] rows [${cps(tb[y].slice(i, i + 6))}]; lengths ${ta[y].length} / ${tb[y].length}`);
    }
    console.log(`${textDiffer} rows' text differ`);
} else if (cmd === 'decode') {
    // In a node of its own, whose collector can be asked to run and whose young generation holds a pass.
    const r = spawnSync(process.execPath, ['--expose-gc', '--max-semi-space-size=512', 'run.mjs', 'decode-in', ...args], { stdio: 'inherit' });
    good = r.status === 0;
} else if (cmd === 'decode-in') {
    good = await decodeBench(args[0]);
} else if (cmd === 'test') {
    good = await runTests((args[0] ?? 'chromium,webkit,firefox').split(','), args[1]);
} else if (cmd === 'bench') {
    const [bname, rs, secs] = args;
    const sections = (secs ?? 'throughput,echo,redraw,idle,memory').split(',');
    const result = { load: loadavg(), cores: readFileSync('/proc/cpuinfo', 'utf8').split('\n').filter((l) => l.startsWith('processor')).length, runs: [] };
    for (const r of rs.split(',')) {
        process.stderr.write(`${bname} ${r}\n`);
        result.runs.push(await bench(bname, r, sections));
    }
    result.loadEnd = loadavg();
    process.stdout.write(JSON.stringify(result) + '\n');
} else if (cmd === 'benchall') {
    // benchall [runs] [steps] [browsers] [renderers] [sections]: a part of the plan.
    const part = (i) => (args[i] && args[i] !== 'all' ? args[i].split(',') : undefined);
    await benchAll(Number(args[0] ?? 3), part(1), part(2), part(3), part(4));
} else {
    console.error('usage: run.mjs unit | cells | test [browsers] [filter] | bench <browser> <renderers> [sections]');
    good = false;
}
srv?.close();
process.exit(good ? 0 : 1);
