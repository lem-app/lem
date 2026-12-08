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

// ADR-0015 step 0: what every measurement shares. Results go, one JSON
// line per measurement, to results/panes-measure/<engine>.jsonl, which
// scripts/panes-measure.sh copies out. The browser's processes are read
// from /proc: the test process runs in the same container as the browser.

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { test, type Page } from '@playwright/test';

const OUT = new URL('../results/panes-measure/', import.meta.url);

export function record(name: string, data: unknown): void {
  const engine = test.info().project.name;
  mkdirSync(OUT, { recursive: true });
  const line = JSON.stringify({ name, engine, at: new Date().toISOString(), data });
  appendFileSync(new URL(`${engine}.jsonl`, OUT), line + '\n');
  // And in the report, for a quick look.
  console.log(`MEASURE ${engine} ${name} ${JSON.stringify(data)}`);
}

export interface Proc {
  pid: number;
  kind: string;
  /** Proportional set size, KiB (smaps_rollup). */
  pss: number;
  rss: number;
  /** utime + stime, clock ticks. */
  cpu: number;
}

const TICK = 100; // USER_HZ on Linux

function kindOf(cmd: string): string | null {
  if (!cmd.includes('ms-playwright')) return null;
  if (cmd.includes('--type=renderer')) return 'chromium-renderer';
  if (cmd.includes('--type=gpu-process')) return 'chromium-gpu';
  const t = /--type=([a-z-]+)/.exec(cmd);
  if (t) return `chromium-${t[1]}`;
  if (cmd.includes('-contentproc')) {
    const last = cmd.trim().split(/\s+/).pop() ?? '';
    return `firefox-${last}`;
  }
  if (cmd.includes('WebKitWebProcess') || cmd.includes('WPEWebProcess')) return 'webkit-web';
  if (cmd.includes('WebKitNetworkProcess') || cmd.includes('WPENetworkProcess')) return 'webkit-network';
  if (cmd.includes('WebKitGPUProcess') || cmd.includes('WPEGPUProcess')) return 'webkit-gpu';
  if (/chrom(e|ium)/.test(cmd)) return 'chromium-browser';
  if (cmd.includes('firefox')) return 'firefox-parent';
  return 'webkit-ui-or-other';
}

/** Every process of the browsers under /ms-playwright, with its memory and
 * CPU time. */
export function procs(): Proc[] {
  const out: Proc[] = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const cmd = readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0/g, ' ');
      const kind = kindOf(cmd);
      if (kind === null) continue;
      const roll = readFileSync(`/proc/${d}/smaps_rollup`, 'utf8');
      const pss = Number(/^Pss:\s+(\d+)/m.exec(roll)?.[1] ?? 0);
      const rss = Number(/^Rss:\s+(\d+)/m.exec(roll)?.[1] ?? 0);
      const stat = readFileSync(`/proc/${d}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const cpu = Number(f[11]) + Number(f[12]);
      out.push({ pid: Number(d), kind, pss, rss, cpu });
    } catch {
      // gone, or a kernel thread
    }
  }
  return out;
}

/** The content processes: where documents and frames run. */
export const isContent = (p: Proc): boolean =>
  p.kind === 'chromium-renderer' || p.kind === 'firefox-tab' || p.kind === 'webkit-web';

export function summary(ps: Proc[]): Record<string, unknown> {
  const content = ps.filter(isContent);
  const mib = (k: number) => Math.round(k / 1024);
  return {
    processes: ps.length,
    content: content.length,
    contentPssMiB: mib(content.reduce((a, p) => a + p.pss, 0)),
    allPssMiB: mib(ps.reduce((a, p) => a + p.pss, 0)),
    contentEachMiB: content.map((p) => mib(p.pss)).sort((a, b) => b - a),
    kinds: Object.fromEntries([...new Set(ps.map((p) => p.kind))].map((k) => [k, ps.filter((p) => p.kind === k).length])),
  };
}

/** CPU used per process kind between two snapshots, in cores (seconds of
 * CPU per second of wall time). */
export function cpuBetween(a: Proc[], b: Proc[], seconds: number): Record<string, number> {
  const before = new Map(a.map((p) => [p.pid, p.cpu]));
  const out: Record<string, number> = {};
  for (const p of b) {
    const d = (p.cpu - (before.get(p.pid) ?? 0)) / TICK / seconds;
    const k = isContent(p) ? 'content' : p.kind;
    out[k] = Math.round(((out[k] ?? 0) + d) * 100) / 100;
  }
  out.total = Math.round(Object.values(out).reduce((x, y) => x + y, 0) * 100) / 100;
  return out;
}

/** The pid of the process running a document: it allocates a marked
 * 96 MiB in it, and the content process whose PSS rose by most of that is
 * the one. Null if none clearly rose. */
export async function pidOf(run: (code: string) => Promise<unknown>): Promise<number | null> {
  const a = procs().filter(isContent);
  await run('window.__ballast = new Uint8Array(96 * 1024 * 1024).fill(7); 1');
  await new Promise((r) => setTimeout(r, 500));
  const b = procs().filter(isContent);
  await run('window.__ballast = null; 1');
  const before = new Map(a.map((p) => [p.pid, p.pss]));
  const rose = b.map((p) => ({ pid: p.pid, d: p.pss - (before.get(p.pid) ?? 0) })).sort((x, y) => y.d - x.d);
  const top = rose[0];
  return top !== undefined && top.d > 64 * 1024 ? top.pid : null;
}

export function percentile(xs: number[], q: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((q / 100) * s.length) - 1));
  return Math.round((s[i] ?? 0) * 10) / 10;
}

export function hostInfo(): Record<string, unknown> {
  const cpu = readFileSync('/proc/cpuinfo', 'utf8');
  const model = /^model name\s*:\s*(.+)$/m.exec(cpu)?.[1] ?? 'unknown';
  let quota = 'unlimited';
  try {
    const [q, p] = readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(' ');
    if (q !== 'max') quota = `${Number(q) / Number(p)} CPUs`;
  } catch {
    // cgroup v1 or none
  }
  let mem = 'unlimited';
  try {
    const m = readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (m !== 'max') mem = `${Math.round(Number(m) / 2 ** 30)} GiB`;
  } catch {
    // none
  }
  return { model, quota, mem, load: readFileSync('/proc/loadavg', 'utf8').trim(), headless: process.env.PANES_HEADLESS === '1' };
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** D's fixture log (fixture.ts). */
export interface FxLine {
  t: number;
  ev: string;
  [k: string]: unknown;
}

export async function fxLog(page: Page): Promise<FxLine[]> {
  return page.evaluate(() => (window as unknown as { fx: { log: FxLine[] } }).fx.log.slice());
}

/** A command to a fixture frame, through D's postMessage (no activation
 * reaches the frame by it). */
export async function fxCmd(page: Page, name: string, msg: Record<string, unknown>): Promise<void> {
  await page.evaluate(([n, m]) => (window as unknown as { fx: { cmd(n: string, m: unknown): void } }).fx.cmd(n as string, m), [name, msg] as const);
}

/** Waits for a frame's report of the command it ran, and returns it. */
export async function fxDid(page: Page, name: string, what: string, since: number, timeout = 20_000): Promise<FxLine> {
  const end = Date.now() + timeout;
  for (;;) {
    // A frame's report keeps its own ev ('did', 'f-keydown', ...) and
    // carries `from`, its name.
    const did = (await fxLog(page)).filter((x) => x.ev === 'did' && x['from'] === name && x['do'] === what && x.t >= since);
    const last = did[did.length - 1];
    if (last !== undefined) return last;
    if (Date.now() > end) throw new Error(`no report of ${what} from ${name}`);
    await sleep(50);
  }
}

/** D's clock, as its log counts it. */
export async function fxNow(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { fx: { now(): number } }).fx.now());
}

/** Real X input through Xvfb (xdotool), beside Playwright's injected input:
 * the events take the browser's own input path from the display server,
 * as a user's mouse does. Page coordinates are mapped to the screen by a
 * sweep: the pointer is moved down the screen until D sees a move, whose
 * clientX/clientY give the page's origin on the screen. Headed runs only. */
export interface XMouse {
  move(x: number, y: number): Promise<void>;
  down(): Promise<void>;
  up(): Promise<void>;
  click(x: number, y: number): Promise<void>;
  offset: { dx: number; dy: number };
}

const xdo = (...args: string[]) => execFileSync('xdotool', args, { env: process.env });

export async function xMouse(page: Page): Promise<XMouse | null> {
  if (!process.env['DISPLAY']) return null;
  const last = () => page.evaluate(() => (window as unknown as { fx: { lastMove(): { cx: number; cy: number } | null } }).fx.lastMove());
  let before = JSON.stringify(await last());
  let offset: { dx: number; dy: number } | null = null;
  for (let y = 3; y < 700 && offset === null; y += 7) {
    xdo('mousemove', '1003', String(y));
    await sleep(40);
    const m = await last();
    if (m !== null && JSON.stringify(m) !== before) offset = { dx: 1003 - m.cx, dy: y - m.cy };
    before = JSON.stringify(m);
  }
  if (offset === null) return null;
  const o = offset;
  const at = (x: number, y: number) => [String(Math.round(x + o.dx)), String(Math.round(y + o.dy))];
  return {
    offset: o,
    async move(x, y) {
      xdo('mousemove', ...at(x, y));
      await sleep(16);
    },
    async down() {
      xdo('mousedown', '1');
      await sleep(16);
    },
    async up() {
      xdo('mouseup', '1');
      await sleep(16);
    },
    async click(x, y) {
      xdo('mousemove', ...at(x, y));
      await sleep(30);
      xdo('click', '1');
      await sleep(16);
    },
  };
}
