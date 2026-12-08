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

// M-1, M-11 (ADR-0015 §7.1, §7.6), against the real dashboard and
// terminal frames, with the fake host as the engine:
//  - memory of every browser process, and which documents share one, with
//    1, 4, 8, 16 and 20 live terminal panes (up to 8 shown, the rest live
//    and hidden, as away panes are), and 3 app panes on top;
//  - keystroke-to-echo in the focused terminal with 1, 4, 6 and 8 shown
//    and 0 to 7 others streaming a build log (200 lines a second each),
//    and CPU meanwhile;
//  - a shown terminal frame's process killed (SIGKILL, as the system's
//    out-of-memory killer does): which panes die with it, what D shows,
//    and how many connections each pane makes to recover.

import { existsSync, writeFileSync } from 'node:fs';
import { test, type Frame, type Page } from '@playwright/test';
import { cpState, RES, signIn, type Res } from '../lib/rt.ts';
import { hookContext } from '../lib/term-hook.ts';
import { addTerminals, alive, colsFor, echo, focusTerm, openAll, stream, streamStopAll, termFrame, tile } from './live.ts';
import { cpuBetween, hostInfo, isContent, percentile, pidOf, procs, record, sleep, summary } from './lib.ts';

test.setTimeout(30 * 60_000);

const stats = (xs: number[]) => ({ n: xs.length, p50: percentile(xs, 50), p95: percentile(xs, 95), max: percentile(xs, 100) });

test('M-1 and M-11: live terminal panes, memory, echo, a frame process killed', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  // The terminal hook (live.ts echo reads through it), before any frame loads.
  await hookContext(page.context());
  record('host', hostInfo());
  // Before sign-in, so the dashboard's first inventory read has them.
  const terms = await addTerminals(20);
  await signIn(page);
  const first = terms[0];
  if (first === undefined) throw new Error('no terminals');

  // Memory as panes are opened.
  const memory: Record<string, unknown>[] = [];
  let opened = 0;
  for (const target of [1, 4, 8, 16, 20]) {
    await openAll(page, terms.slice(opened, target));
    opened = target;
    const shown = terms.slice(0, Math.min(target, 8));
    await tile(page, shown, colsFor(shown.length));
    await sleep(3000);
    memory.push({ live: target, shown: shown.length, ...summary(procs()) });
  }
  const dPid = await pidOf((code) => page.evaluate(code));
  record('M-1 memory by live terminal panes (idle)', { dPid, steps: memory });

  // Which process each terminal frame runs in (a marked allocation each).
  const frames = new Map<string, Frame>();
  for (const t of terms) frames.set(t.id, await termFrame(page, t));
  const pidOfTerm: Record<string, number | null> = {};
  for (const t of terms) {
    const f = frames.get(t.id);
    pidOfTerm[t.label] = f ? await pidOf((code) => f.evaluate(code)) : null;
  }
  const distinct = new Set(Object.values(pidOfTerm).filter((p) => p !== null));
  record('M-1 processes of terminal frames', {
    dPid,
    framePids: pidOfTerm,
    distinctFrameProcesses: distinct.size,
    anyInD: Object.values(pidOfTerm).some((p) => p === dPid),
    content: procs().filter(isContent).map((p) => ({ pid: p.pid, pssMiB: Math.round(p.pss / 1024) })),
  });

  // Echo in the focused terminal (the first), others streaming.
  const configs: { shown: number; streaming: number; hiddenStreaming?: number }[] = [
    { shown: 1, streaming: 0 },
    { shown: 4, streaming: 0 },
    { shown: 4, streaming: 3 },
    { shown: 6, streaming: 0 },
    { shown: 6, streaming: 5 },
    { shown: 8, streaming: 0 },
    { shown: 8, streaming: 1 },
    { shown: 8, streaming: 4 },
    { shown: 8, streaming: 7 },
    { shown: 8, streaming: 7, hiddenStreaming: 12 },
  ];
  const echoes: Record<string, unknown>[] = [];
  const focused = frames.get(first.id);
  if (focused === undefined) throw new Error('no frame');
  for (const c of configs) {
    const shown = terms.slice(0, c.shown);
    await tile(page, shown, colsFor(c.shown));
    const busy = [...terms.slice(1, 1 + c.streaming), ...terms.slice(8, 8 + (c.hiddenStreaming ?? 0))];
    for (const t of busy) await stream(t, 200);
    await focusTerm(page, first);
    await sleep(2000);
    const a = procs();
    const t0 = Date.now();
    const e = await echo(page, focused, 50);
    const b = procs();
    await streamStopAll();
    echoes.push({ live: 20, ...c, dom: stats(e.dom), next: stats(e.next), missed: e.missed, cpuCores: cpuBetween(a, b, (Date.now() - t0) / 1000), mem: summary(b) });
    await sleep(1500);
  }
  record('M-1 echo latency', echoes);

  // Three app panes as well (each an app's connection frame, its worker
  // and its content frame).
  const before = summary(procs());
  let apps = 'opened';
  try {
    await openAll(page, [RES.a1, RES.a2, RES.a3]);
  } catch (e) {
    apps = `failed: ${(e as Error).message.split('\n')[0] ?? ''}`;
  }
  await tile(page, terms.slice(0, 8), 4);
  await sleep(3000);
  record('M-1 memory with 3 app panes added', { apps, before, after: summary(procs()) });

  // M-11: kill the process of a shown terminal other than the focused one.
  const victim = terms[2];
  if (victim === undefined) throw new Error('no victim');
  await tile(page, terms.slice(0, 8), 4);
  await sleep(1000);
  // Where every frame found runs in D's process (WebKit), the victim's is D's too
  // even when its own marker was not seen.
  const known = Object.values(pidOfTerm).filter((p): p is number => p !== null);
  const vPid = pidOfTerm[victim.label] ?? (known.length > 0 && known.every((p) => p === dPid) ? dPid : null);
  const sameProcess = terms.filter((t) => vPid !== null && (pidOfTerm[t.label] ?? (vPid === dPid ? dPid : null)) === vPid).map((t) => t.label);
  // Playwright marks the whole page crashed when an out-of-process frame's
  // renderer dies (Chromium: its frame session's Inspector.targetCrashed)
  // and then refuses every call on the page. So on Chromium D is read over
  // a CDP session of its own, opened before the kill; frames are judged
  // alive by their processes.
  let crashEvent = false;
  page.on('crash', () => {
    crashEvent = true;
  });
  const cdp = test.info().project.name === 'chromium' ? await page.context().newCDPSession(page) : null;
  const dEval = async (expression: string): Promise<unknown> => {
    const run = async () => {
      if (cdp === null) return page.evaluate(expression);
      const r = (await cdp.send('Runtime.evaluate', { expression, returnByValue: true })) as { result: { value?: unknown }; exceptionDetails?: unknown };
      if (r.exceptionDetails !== undefined) throw new Error('D threw');
      return r.result.value;
    };
    return Promise.race([run(), sleep(3000).then(() => { throw new Error('D does not answer'); })]);
  };
  const statusExpr = `(() => { const o = {}; for (const id of ${JSON.stringify(terms.map((t) => t.id))}) o[id] = document.querySelector('[data-testid="tab-' + id + '"]')?.getAttribute('data-status') ?? null; return o; })()`;
  const slotTextExpr = `document.querySelector('[data-testid="slot-${victim.id}"]')?.innerText ?? null`;
  const procAlive = (pid: number | null | undefined) => pid !== null && pid !== undefined && existsSync(`/proc/${pid}`);
  let dGone = false;
  const tKill = Date.now();
  const conns0 = (await cpState()).connections.length;
  const statusBefore = (await dEval(statusExpr)) as Record<string, string | null>;
  if (vPid !== null) process.kill(vPid, 'SIGKILL');
  const timeline: Record<string, unknown>[] = [];
  const all: Res[] = terms;
  const firstNotOpen: Record<string, number> = {};
  const backOpen: Record<string, number> = {};
  let quiet = 0;
  for (let s = 0; s < 120; s++) {
    await sleep(1000);
    let st: Record<string, string | null>;
    try {
      st = (await dEval(statusExpr)) as Record<string, string | null>;
    } catch {
      timeline.push({ s: s + 1, d: 'no answer', dProcess: procAlive(dPid) });
      if (!procAlive(dPid)) {
        dGone = true;
        break;
      }
      continue;
    }
    for (const t of all) {
      if (st[t.id] !== 'open' && firstNotOpen[t.label] === undefined) firstNotOpen[t.label] = s + 1;
      if (st[t.id] === 'open' && firstNotOpen[t.label] !== undefined && backOpen[t.label] === undefined) backOpen[t.label] = s + 1;
    }
    const notOpen = all.filter((t) => st[t.id] !== 'open').map((t) => `${t.label}:${st[t.id]}`);
    const deadProcesses = all.filter((t) => { const p = pidOfTerm[t.label] ?? (vPid === dPid ? dPid : null); return p !== null && !procAlive(p); }).map((t) => t.label);
    timeline.push({ s: s + 1, notOpen, deadProcesses, victimSlot: ((await dEval(slotTextExpr).catch(() => null)) as string | null)?.slice(0, 160) ?? null });
    const down = Object.keys(firstNotOpen);
    quiet = down.every((l) => backOpen[l] !== undefined) ? quiet + 1 : 0;
    // Stop once 30 s have passed and every pane that went down is back,
    // or after 60 s with nothing down (D never noticed).
    if ((s >= 30 && down.length > 0 && quiet >= 5) || (s >= 60 && down.length === 0)) break;
  }
  const conns = (await cpState()).connections.slice(conns0);
  const perResource: Record<string, number> = {};
  for (const c of conns) {
    const t = terms.find((x) => x.id === c.resource);
    perResource[t ? t.label : c.resource] = (perResource[t ? t.label : c.resource] ?? 0) + 1;
  }
  // Does the victim's pane work again? Its terminal's echo, if D shows it open.
  let victimEchoes: boolean | null = null;
  if (!dGone && cdp === null) {
    const f = await termFrame(page, victim).catch(() => null);
    victimEchoes = f === null ? false : await alive(f);
  }
  if (cdp !== null) {
    const shot = (await cdp.send('Page.captureScreenshot', { format: 'png' }).catch(() => null)) as { data: string } | null;
    if (shot !== null) writeFileSync(new URL(`../results/panes-measure/m11-${test.info().project.name}.png`, import.meta.url), Buffer.from(shot.data, 'base64'));
  } else if (!dGone) {
    await page.screenshot({ path: new URL(`../results/panes-measure/m11-${test.info().project.name}.png`, import.meta.url).pathname }).catch(() => undefined);
  }
  // Keep only the seconds where something changed.
  const changes = timeline.filter((x, i) => i === 0 || JSON.stringify({ ...x, s: 0 }) !== JSON.stringify({ ...timeline[i - 1], s: 0 }));
  record('M-11 a terminal frame process killed', {
    victim: victim.label,
    victimPid: vPid,
    dPid,
    framesInThatProcess: sameProcess,
    dKilledToo: vPid !== null && vPid === dPid,
    dProcessGone: dGone,
    playwrightCrashEvent: crashEvent,
    statusesBefore: Object.values(statusBefore).every((v) => v === 'open') ? 'all open' : statusBefore,
    secondsWatched: (Date.now() - tKill) / 1000,
    firstNotOpenAt: firstNotOpen,
    backOpenAt: backOpen,
    newConnectionsByPane: perResource,
    victimFrameAnswers: victimEchoes,
    timeline: changes,
  });
});

// Keep the type import used under every configuration.
export type { Page };
