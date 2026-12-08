// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// The terminal's speed, before and after a renderer or flow-control change
// (terminal stage 1a: xterm.js 6, WebGL, credit granted as xterm parses),
// against the real dashboard and terminal frame with the fake host:
//   F-1 keystroke-to-echo in the focused terminal, 8 shown, with 0, 1, 4
//       and 7 others streaming a build log (200 lines a second each), and
//       CPU meanwhile; which renderer each frame drew with;
//   F-2 a flood (the fake host's "flood": output as fast as the frame's
//       credit allows): how much xterm held unparsed at most, how fast it
//       went, the processes' memory, and the time from Ctrl+C (the key's
//       own timestamp) until "flood stopped" was parsed and drawn;
//   F-3 the WebGL glyph atlas (the security review's S3-3): the fake host's
//       "glyphs" (a line every 20 ms of random CJK cells in random
//       truecolor, nearly every cell a glyph not drawn before) for 90 s,
//       the processes' memory every 10 s. Under WebGL (the software GL
//       passed off as a GPU, termRenderer 'webgl') unless RT_TERM_RENDERER
//       says otherwise (dom: the same flood without an atlas).
// Renderer-agnostic: the terminal hook (lib/term-hook.ts) gives the
// frame's xterm, so the echo is read from xterm's own render event and
// buffer, not from the DOM renderer's rows. RT_TERM_RENDERER=dom takes
// WebGL away (term.js falls back to the DOM renderer).

import { test, type Frame, type Page } from '@playwright/test';
import { hostLog, signIn, type Res } from '../lib/rt.ts';
import { RENDERER, hookContext, termStats } from '../lib/term-hook.ts';
import { addTerminals, colsFor, focusTerm, openAll, stream, streamStopAll, termFrame, tile } from './live.ts';
import { cpuBetween, hostInfo, percentile, procs, record, sleep, summary } from './lib.ts';

test.setTimeout(30 * 60_000);

const stats = (xs: number[]) => ({ n: xs.length, p50: percentile(xs, 50), p95: percentile(xs, 95), max: percentile(xs, 100) });

// In the frame: key presses of `x` (trusted) start a measurement; xterm's
// render event that first shows one more `x` on the screen ends it
// (`drawn`), and the animation frame after that (`next`).
const ECHO_PROBE = `(() => {
  const T = window.__lemT;
  if (!T || !T.term) return false;
  if (window.__echo) { window.__echo.drawn.length = 0; window.__echo.next.length = 0; return true; }
  const term = T.term;
  const count = () => {
    const b = term.buffer.active;
    let n = 0;
    for (let i = 0; i < term.rows; i++) {
      const m = (b.getLine(b.viewportY + i)?.translateToString(true) ?? '').match(/x/g);
      n += m ? m.length : 0;
    }
    return n;
  };
  const E = window.__echo = { drawn: [], next: [], pending: null };
  addEventListener('keydown', (e) => { if (e.key === 'x' && e.isTrusted) E.pending = { t0: e.timeStamp, before: count() }; }, true);
  term.onRender(() => {
    const p = E.pending;
    if (p && count() > p.before) {
      E.pending = null;
      E.drawn.push(performance.now() - p.t0);
      requestAnimationFrame(() => E.next.push(performance.now() - p.t0));
    }
  });
  return true;
})()`;

async function echo(page: Page, f: Frame, n: number): Promise<{ drawn: number[]; next: number[]; missed: number }> {
  if (!(await f.evaluate(ECHO_PROBE))) throw new Error('no terminal hook');
  let missed = 0;
  for (let i = 0; i < n; i++) {
    await page.keyboard.press('x');
    try {
      await f.waitForFunction((k) => (window as unknown as { __echo: { next: number[] } }).__echo.next.length >= k, i + 1 - missed, { polling: 10, timeout: 3000 });
    } catch {
      missed++;
    }
    await sleep(40 + Math.floor(Math.random() * 50));
    if (i % 40 === 39) {
      await page.keyboard.press('Enter');
      await sleep(150);
    }
  }
  const got = await f.evaluate(() => {
    const e = (window as unknown as { __echo: { drawn: number[]; next: number[] } }).__echo;
    return { drawn: e.drawn.slice(), next: e.next.slice() };
  });
  return { ...got, missed };
}

test('F-1 echo with others streaming, 8 shown', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await hookContext(page.context());
  record('host', hostInfo());
  const terms = await addTerminals(8);
  await signIn(page);
  const first = terms[0];
  if (first === undefined) throw new Error('no terminals');
  await openAll(page, terms);
  await tile(page, terms, colsFor(8));
  await sleep(3000);
  const frames: Frame[] = [];
  for (const t of terms) frames.push(await termFrame(page, t));
  const renderers: string[] = [];
  for (const f of frames) renderers.push((await termStats(f)).renderer);
  record('F-1 renderers', { renderers, mem: summary(procs()) });
  const focused = frames[0];
  if (focused === undefined) throw new Error('no frame');
  const out: Record<string, unknown>[] = [];
  for (const streaming of [0, 1, 4, 7]) {
    const busy: Res[] = terms.slice(1, 1 + streaming);
    for (const t of busy) await stream(t, 200);
    await focusTerm(page, first);
    await sleep(2000);
    const a = procs();
    const t0 = Date.now();
    const e = await echo(page, focused, 50);
    const b = procs();
    await streamStopAll();
    out.push({ shown: 8, streaming, drawn: stats(e.drawn), next: stats(e.next), missed: e.missed, cpuCores: cpuBetween(a, b, (Date.now() - t0) / 1000), mem: summary(b) });
    await sleep(1500);
  }
  record('F-1 echo latency', out);
});

test('F-2 a flood: what xterm holds, memory, and Ctrl+C', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await hookContext(page.context());
  const terms = await addTerminals(1);
  await signIn(page);
  const t = terms[0];
  if (t === undefined) throw new Error('no terminal');
  await openAll(page, [t]);
  await tile(page, [t], 1);
  await sleep(2000);
  const f = await termFrame(page, t);
  const trials: Record<string, unknown>[] = [];
  for (let trial = 0; trial < 3; trial++) {
    await focusTerm(page, t);
    await f.evaluate(() => {
      const T = (window as unknown as { __lemT: { maxPending: number; pending: number } }).__lemT;
      T.maxPending = T.pending;
    });
    const s0 = await termStats(f);
    const before = summary(procs());
    const tFlood = Date.now();
    await page.keyboard.type('flood\r');
    // The flood runs for 4 s; memory and xterm's queue meanwhile.
    const samples: Record<string, unknown>[] = [];
    for (let i = 0; i < 4; i++) {
      await sleep(1000);
      const s = await termStats(f);
      samples.push({ s: i + 1, pending: s.pending, maxPending: s.maxPending, parsedMiB: +((s.parsed - s0.parsed) / 2 ** 20).toFixed(1), contentPssMiB: summary(procs())['contentPssMiB'] });
    }
    const during = summary(procs());
    // Ctrl+C: from the key's own timestamp until "flood stopped" is in
    // xterm's buffer (parsed) and until the render after that (drawn).
    await f.evaluate(() => {
      const T = (window as unknown as { __lemT: { term: { rows: number; buffer: { active: { viewportY: number; length: number; getLine(y: number): { translateToString(t: boolean): string } | undefined } }; onWriteParsed(f: () => void): { dispose(): void }; onRender(f: () => void): { dispose(): void } } } }).__lemT;
      type CC = { t0: number | null; parsed: number | null; drawn: number | null };
      const w = window as unknown as { __cc: CC };
      const C: CC = { t0: null, parsed: null, drawn: null };
      w.__cc = C;
      const term = T.term;
      const seen = () => {
        const b = term.buffer.active;
        for (let y = Math.max(0, b.length - term.rows - 2); y < b.length; y++) if (b.getLine(y)?.translateToString(true).includes('flood stopped')) return true;
        return false;
      };
      // Playwright's Control+C sends key "C" (its own case), a user's "c".
      addEventListener('keydown', (e) => { if (e.key.toLowerCase() === 'c' && e.ctrlKey && e.isTrusted && C.t0 === null) C.t0 = e.timeStamp; }, true);
      const a = term.onWriteParsed(() => {
        if (C.t0 !== null && C.parsed === null && seen()) {
          C.parsed = performance.now() - C.t0;
          a.dispose();
        }
      });
      const r = term.onRender(() => {
        if (C.parsed !== null && C.drawn === null) {
          C.drawn = performance.now() - (C.t0 ?? 0);
          r.dispose();
        }
      });
    });
    const tCc = Date.now();
    await page.keyboard.press('Control+C');
    let cc: { t0: number | null; parsed: number | null; drawn: number | null } = { t0: null, parsed: null, drawn: null };
    for (let i = 0; i < 600 && cc.drawn === null; i++) {
      await sleep(50);
      cc = await f.evaluate(() => (window as unknown as { __cc: { t0: number | null; parsed: number | null; drawn: number | null } }).__cc);
    }
    const s1 = await termStats(f);
    const stdin = (await hostLog('stdin')).filter((l) => l.at >= tCc && String(l['data']).includes('\x03'));
    const flood = (await hostLog('flood')).filter((l) => l.at >= tFlood);
    trials.push({
      trial,
      renderer: s1.renderer,
      ctrlC: { parsedMs: cc.parsed, drawnMs: cc.drawn, reachedHostMs: stdin[0] ? stdin[0].at - tCc : null },
      maxPendingKiB: Math.round(s1.maxPending / 1024),
      parsedMiB: +((s1.parsed - s0.parsed) / 2 ** 20).toFixed(1),
      hostSentMiB: flood.length > 1 ? +(Number(flood[flood.length - 1]?.['sent'] ?? 0) / 2 ** 20).toFixed(1) : null,
      samples,
      mem: { before, during, after: summary(procs()) },
    });
    await sleep(3000);
  }
  record('F-2 flood and Ctrl+C', trials);
});

test('F-3 the glyph atlas: a flood of new glyphs, memory over time', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await hookContext(page.context(), RENDERER === 'auto' ? 'webgl' : RENDERER);
  const terms = await addTerminals(1);
  await signIn(page);
  const t = terms[0];
  if (t === undefined) throw new Error('no terminal');
  await openAll(page, [t]);
  await tile(page, [t], 1);
  await sleep(3000);
  const f = await termFrame(page, t);
  await focusTerm(page, t);
  const gpu = () => f.evaluate(() => document.getElementById('terminal')?.dataset['gpu'] ?? null);
  const s0 = await termStats(f);
  const samples: Record<string, unknown>[] = [{ s: 0, renderer: s0.renderer, gpu: await gpu(), parsedMiB: 0, mem: summary(procs()) }];
  await page.keyboard.type('glyphs\r');
  for (let i = 1; i <= 9; i++) {
    await sleep(10_000);
    const st = await termStats(f);
    samples.push({ s: i * 10, renderer: st.renderer, gpu: await gpu(), parsedMiB: +((st.parsed - s0.parsed) / 2 ** 20).toFixed(1), mem: summary(procs()) });
  }
  await page.keyboard.press('Control+C');
  await sleep(5000);
  const st = await termStats(f);
  samples.push({ s: 'after ^C', renderer: st.renderer, gpu: await gpu(), parsedMiB: +((st.parsed - s0.parsed) / 2 ** 20).toFixed(1), mem: summary(procs()) });
  record('F-3 glyph atlas', samples);
});
