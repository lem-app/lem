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

// ADR-0015 step 0 against the real dashboard and terminal frame, with the
// fake CP and fake host in the same container (measure-panes/entry.sh):
// helpers to open many terminals, lay their slots out as a tiled
// workspace would, and drive and read them.

import { expect, type Frame, type Page } from '@playwright/test';
import { D, HOST_API, open, originOf, type Res } from '../lib/rt.ts';
import { sleep } from './lib.ts';

/** Adds `count` terminals to alpha on the fake CP. */
export async function addTerminals(count: number): Promise<Res[]> {
  const r = await fetch(`${D}/__rt/terminals`, { method: 'POST', body: JSON.stringify({ machine: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA', count }) });
  if (r.status !== 200) throw new Error(`terminals: ${r.status}`);
  return ((await r.json()) as { machine: string; id: string; label: string }[]).map((t) => ({ machine: t.machine, id: t.id, label: t.label }) as unknown as Res);
}

export async function openAll(page: Page, list: Res[]): Promise<void> {
  for (const r of list) await open(page, r);
}

/** Lays the slots of `shown` out in a grid of `cols` columns, as a tiled
 * workspace places them (§5.1: a slot's rectangle by its style, frames
 * never moved); every other slot, and D's two pane headers and state
 * cards, are display: none (the frames of hidden slots stay live, as
 * today's hidden tabs do). */
export async function tile(page: Page, shown: Res[], cols: number): Promise<void> {
  const rows = Math.max(1, Math.ceil(shown.length / cols));
  await page.evaluate(
    ([ids, c, r]) => {
      const panes = document.querySelector<HTMLElement>('[data-testid=panes]');
      if (panes === null) throw new Error('no panes');
      panes.style.display = 'grid';
      panes.style.gridTemplateColumns = `repeat(${c}, minmax(0, 1fr))`;
      panes.style.gridTemplateRows = `repeat(${r}, minmax(0, 1fr))`;
      panes.style.gap = '8px';
      for (const el of Array.from(panes.children) as HTMLElement[]) {
        const t = el.dataset['testid'] ?? '';
        const i = t.startsWith('slot-') ? ids.indexOf(t.slice(5)) : -1;
        if (i < 0) {
          el.style.display = 'none';
          continue;
        }
        el.style.display = 'flex';
        el.style.gridColumn = String((i % c) + 1);
        el.style.gridRow = String(Math.floor(i / c) + 1);
      }
    },
    [shown.map((s): string => s.id), cols, rows] as const,
  );
  await sleep(500);
}

export const colsFor = (n: number): number => (n <= 1 ? 1 : n <= 4 ? 2 : n <= 6 ? 3 : 4);

export async function termFrame(page: Page, r: Res): Promise<Frame> {
  const url = `${await originOf(r)}/__bb/term`;
  await expect.poll(() => page.frames().some((f) => f.url() === url), { timeout: 20_000 }).toBe(true);
  const f = page.frames().find((x) => x.url() === url);
  if (!f) throw new Error('no frame');
  return f;
}

export async function stream(r: Res, lines: number): Promise<void> {
  const res = await fetch(`${HOST_API}/stream?terminal=${encodeURIComponent(r.id)}&lines=${lines}`);
  if (res.status !== 204) throw new Error(`stream ${r.id}: ${res.status} ${await res.text()}`);
}

export async function streamStopAll(): Promise<void> {
  await fetch(`${HOST_API}/stream?stop=all`);
}

/** Clicks the middle of a terminal's slot: the keys go to its xterm. */
export async function focusTerm(page: Page, r: Res): Promise<void> {
  const box = await page.getByTestId(`slot-${r.id}`).boundingBox();
  if (box === null) throw new Error(`slot ${r.id} not shown`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await sleep(200);
}

// Read through the terminal hook (../lib/term-hook.ts, which the test adds
// to the context before the frames load): xterm's WebGL renderer keeps no
// rows in the DOM. `dom` is now xterm's render event that first shows one
// more x on the screen (either renderer), `next` the animation frame after.
const ECHO_PROBE = `(() => {
  const T = window.__lemT;
  if (!T || !T.term) return false;
  if (window.__echo) { window.__echo.dom.length = 0; window.__echo.next.length = 0; return true; }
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
  const E = window.__echo = { dom: [], next: [], pending: null };
  addEventListener('keydown', (e) => { if (e.key === 'x' && e.isTrusted) E.pending = { t0: e.timeStamp, before: count() }; }, true);
  term.onRender(() => {
    const p = E.pending;
    if (p && count() > p.before) {
      E.pending = null;
      E.dom.push(performance.now() - p.t0);
      requestAnimationFrame(() => E.next.push(performance.now() - p.t0));
    }
  });
  return true;
})()`;

/** Keystroke-to-echo in a focused terminal: the key's own timestamp
 * (event.timeStamp, when the input event was made) to xterm's render that
 * shows the echoed character (`dom`), and to the start of the next frame
 * after it, by which it has been painted (`next`). n keys, 40 to 90 ms
 * apart, Enter every 40. */
export async function echo(page: Page, f: Frame, n: number): Promise<{ dom: number[]; next: number[]; missed: number }> {
  if (!(await f.evaluate(ECHO_PROBE))) throw new Error('no terminal hook: hookContext before the page loads');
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
    const e = (window as unknown as { __echo: { dom: number[]; next: number[] } }).__echo;
    return { dom: e.dom.slice(), next: e.next.slice() };
  });
  return { ...got, missed };
}

/** Each terminal's tab status in D (TabStrip's data-status). */
export async function statuses(page: Page, list: Res[]): Promise<Record<string, string | null>> {
  return page.evaluate((ids) => {
    const out: Record<string, string | null> = {};
    for (const id of ids) out[id] = document.querySelector(`[data-testid="tab-${id}"]`)?.getAttribute('data-status') ?? null;
    return out;
  }, list.map((r) => r.id));
}

/** Whether a frame answers within a second. */
export async function alive(f: Frame | undefined): Promise<boolean> {
  if (f === undefined || f.isDetached()) return false;
  return Promise.race([f.evaluate(() => 1).then(() => true, () => false), sleep(1000).then(() => false)]);
}
