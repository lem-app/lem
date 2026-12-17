// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A terminal frame's speed figures (term.js, TripTimes). The frame's realm is the dashboard's own
// code, but its answer is still read as numbers only, in their bounds, and shown, never acted on.

import type { TerminalTimings, Timing } from '@/api/types';

// How often an open Terminal details asks again.
export const TIMINGS_ASK_MS = 1000;

const KEEP = 256;
const MAX_MS = 600_000;

const whole = (v: unknown, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;

function timingOk(t: unknown): t is Timing {
  if (typeof t !== 'object' || t === null) return false;
  const { n, p50, p95 } = t as Record<string, unknown>;
  if (!whole(n, KEEP) || !whole(p50, MAX_MS) || !whole(p95, MAX_MS)) return false;
  return n === 0 ? p50 === 0 && p95 === 0 : p50 <= p95;
}

export function timingsOk(t: unknown): t is TerminalTimings {
  if (typeof t !== 'object' || t === null) return false;
  const m = t as Record<string, unknown>;
  return (m.r === 'xterm' || m.r === 'rows') && timingOk(m.key) && timingOk(m.open) && timingOk(m.back);
}

export const RENDERER_NAME: Record<TerminalTimings['r'], string> = {
  xterm: 'xterm.js',
  rows: 'New terminal renderer',
};

export const TIMING_ROWS = [
  ['key', 'Key to screen'],
  ['open', 'Opening'],
  ['back', 'Coming back'],
] as const;

export const ms = (n: number) => `${n} ms`;

export function timingsText(t: TerminalTimings, path: string): string {
  const lines = [`Renderer: ${RENDERER_NAME[t.r]}`, `Path: ${path}`];
  for (const [k, label] of TIMING_ROWS) {
    const f = t[k];
    lines.push(
      f.n === 0 ? `${label}: none` : `${label}: median ${ms(f.p50)}, 95th ${ms(f.p95)}, count ${f.n}`,
    );
  }
  return lines.join('\n') + '\n';
}
