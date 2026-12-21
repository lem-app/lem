// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the benches share: a terminal driven through the dashboard, sums, and
// the pace that keeps a run under the control plane's limits.

import { readFileSync } from 'node:fs';
import { expect, type BrowserContext, type Frame, type Page } from '@playwright/test';
import { activateFrame, createTerminal, resourceFrame, sleep, tab, type Res } from '../lib/lem.ts';
import { hasTerm, rows, shown, type Shown } from './hook.ts';

// The same bounds the scripts refuse by before anything is built; here for a
// run started another way. Above them a run takes hours, fills the machine's
// memory with terminals, or waits out the control plane's limits.
export const num = (name: string, d: number, least: number, most: number, whole = true): number => {
  const v = process.env[name];
  if (v === undefined || v === '') return d;
  const n = Number(v);
  if (!Number.isFinite(n) || n < least || n > most || (whole && !Number.isInteger(n))) throw new Error(`${name} is ${least} to ${most}, not ${v}`);
  return n;
};

export interface Sum {
  n: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
  sd: number;
}

/** Nearest rank, as e2e/termload does: a percentile is a value that was measured. */
export function summarize(v: number[]): Sum {
  const s = [...v].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return { n: 0, min: NaN, p50: NaN, p95: NaN, p99: NaN, max: NaN, mean: NaN, sd: NaN };
  const pct = (p: number) => s[Math.max(0, Math.ceil(p * n) - 1)] ?? NaN;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) * (b - mean), 0) / n);
  return { n, min: s[0] ?? NaN, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: s[n - 1] ?? NaN, mean, sd };
}

export const load = (): string => readFileSync('/proc/loadavg', 'utf8').trim().split(' ').slice(0, 3).join(' ');

export interface T {
  context: BrowserContext;
  page: Page;
  r: Res;
  f: Frame;
  prompt: string;
}

/** An answer from the page that never comes must end a section, not the run. */
export function within<V>(p: Promise<V>, ms: number, what: string): Promise<V> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<V>((_, no) => {
    timer = setTimeout(() => no(new Error(`${what}: nothing within ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

// The control plane's own limits on new connections, which a measurement must
// stay under as a person does: 90 relay credentials a user in ten minutes,
// 30 connections a user a minute, and 12 to one resource in five minutes.
const LIMITS = [
  { key: (_: string) => 'mints', most: 70, ms: 600_000 },
  { key: (_: string) => 'user', most: 24, ms: 60_000 },
  { key: (id: string) => id, most: 11, ms: 300_000 },
];
const starts = new Map<string, number[]>();
export async function budget(resource = ''): Promise<void> {
  for (const l of LIMITS) {
    if (l.key(resource) === '') continue;
    const at = starts.get(l.key(resource)) ?? [];
    starts.set(l.key(resource), at);
    while (at.length > 0 && Date.now() - (at[0] ?? 0) > l.ms) at.shift();
    if (at.length >= l.most) {
      await sleep((at[0] ?? 0) + l.ms - Date.now() + 1000);
      at.shift();
    }
  }
  for (const l of LIMITS) if (l.key(resource) !== '') starts.get(l.key(resource))?.push(Date.now());
}

export async function focus(page: Page, f: Frame): Promise<void> {
  const focused = () => f.evaluate(() => document.hasFocus() && document.activeElement?.classList.contains('xterm-helper-textarea') === true);
  await expect
    .poll(
      async () => {
        if (await focused()) return true;
        await activateFrame(page, f);
        await f.locator('.xterm').click();
        // wait-ok: the dashboard can take the keys back just after a click, and nothing says it will not.
        await page.waitForTimeout(300);
        return focused();
      },
      { timeout: 30_000, intervals: [100, 250, 500], message: 'the terminal frame to take the focus, and keep it' },
    )
    .toBe(true);
}

export async function type(t: T, text: string): Promise<void> {
  await focus(t.page, t.f);
  await t.page.keyboard.type(text);
}

/** The shell's own clear-screen key: the screen is then the prompt alone, with no command left on it. */
export async function clear(t: T): Promise<void> {
  await focus(t.page, t.f);
  await t.page.keyboard.press('Control+l');
  await expect.poll(async () => (await rows(t.f)).filter((r) => r !== ''), { timeout: 15_000 }).toEqual([t.prompt.trimEnd()]);
}

async function prompt(t: T, text: string): Promise<void> {
  t.prompt = text;
  await type(t, `export PS1='${text}'\r`);
  await clear(t);
}

export async function frameOf(page: Page, r: Res): Promise<Frame> {
  await expect(tab(page, r)).toHaveAttribute('data-status', 'open', { timeout: 60_000 });
  const f = await resourceFrame(page, r);
  await expect.poll(() => hasTerm(f), { timeout: 30_000 }).toBe(true);
  return f;
}

export async function newTerminal(context: BrowserContext, page: Page, machine: string, text: string): Promise<T> {
  await budget();
  const r = await createTerminal(page, machine);
  await budget(r.id);
  const t: T = { context, page, r, f: await frameOf(page, r), prompt: '' };
  await prompt(t, text);
  return t;
}

export async function shownIn(page: Page, r: Res): Promise<Shown> {
  // The frame's document is replaced while the connection is set up; ask the one that stays.
  for (let i = 0; ; i++) {
    try {
      return await within(shown(await frameOf(page, r)), 60_000, 'the screen the terminal had before');
    } catch (e) {
      if (i >= 5) throw e;
      await sleep(200);
    }
  }
}
