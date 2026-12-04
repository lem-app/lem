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

// The admin pages' one chart (docs/design/admin.md §5): a single-series
// bar chart in SVG, no library and nothing fetched. One colour (foreground
// at 80%), the latest bar in brand orange as the one highlight, no legend
// (the title names the series). Bars have 4-unit rounded tops on a
// baseline and a 2-unit gap; axis text is HTML (it does not scale with the
// drawing): first and last labels only. Every column is a hover and focus
// target taller than its bar, with a tooltip; the chart has role="img", an
// aria-label with the total and the peak, and Show table.

import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export interface Bar {
  /** The column's short label ("3 Dec"). */
  label: string;
  value: number;
}

/** The chart's accessible name: what it shows, the total and the peak. */
export function chartLabel(title: string, bars: readonly Bar[], fmt: (v: number) => string): string {
  if (bars.length === 0) return `${title}: no data`;
  let total = 0;
  let peak: Bar | undefined;
  for (const b of bars) {
    total += b.value;
    if (peak === undefined || b.value > peak.value) peak = b;
  }
  if (peak === undefined || peak.value === 0) return `${title}: none in this period`;
  return `${title}: ${fmt(total)} in total, peak ${fmt(peak.value)} on ${peak.label}`;
}

/** The bars' geometry in a W×H drawing: each bar's x, width, y and height.
 * Exported for the tests. */
export function layout(values: readonly number[], w: number, h: number, gap = 2) {
  const n = values.length;
  const max = Math.max(0, ...values);
  const slot = n === 0 ? 0 : w / n;
  const bw = Math.max(1, slot - gap);
  return values.map((v, i) => {
    const bh = max === 0 ? 0 : (v / max) * h;
    return { x: i * slot + gap / 2, w: bw, y: h - bh, h: bh };
  });
}

/** A bar with a rounded top (radius r) and a square foot on the baseline. */
function barPath(x: number, y: number, w: number, h: number, r: number): string {
  if (h <= 0) return '';
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}

const W = 600;
const H = 140;

export function AdminBars({
  title,
  bars,
  format,
  tooltip,
  className,
}: {
  title: string;
  bars: Bar[];
  /** A value as text, unit included: "4 new users", "182 GB". */
  format: (v: number) => string;
  /** A column's tooltip; default "<label> · <format(value)>". */
  tooltip?: (b: Bar) => string;
  className?: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const tableId = useId();
  const geo = layout(
    bars.map((b) => b.value),
    W,
    H,
  );
  const tip = (b: Bar): string => (tooltip ? tooltip(b) : `${b.label} · ${format(b.value)}`);
  const activeBar = active === null ? undefined : bars[active];
  const first = bars[0];
  const last = bars[bars.length - 1];
  return (
    <figure className={cn('flex flex-col gap-2', className)}>
      <div className="relative">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={chartLabel(title, bars, format)}
          className="block h-auto w-full overflow-visible"
        >
          {geo.map((g, i) => (
            <path
              key={i}
              d={barPath(g.x, g.y, g.w, g.h, 4)}
              className={cn(
                i === bars.length - 1 ? 'fill-brand' : 'fill-foreground/80',
                active !== null && active !== i && 'opacity-50',
              )}
            />
          ))}
          <line x1="0" x2={W} y1={H + 0.5} y2={H + 0.5} className="stroke-border" strokeWidth="1" />
        </svg>
        {/* The hover and focus targets: each column, full height. */}
        <div className="absolute inset-0 flex" onMouseLeave={() => setActive(null)}>
          {bars.map((b, i) => (
            <button
              key={i}
              type="button"
              className="h-full flex-1 cursor-default rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={tip(b)}
              onMouseEnter={() => setActive(i)}
              onFocus={() => setActive(i)}
              onBlur={() => setActive(null)}
            />
          ))}
        </div>
        {activeBar !== undefined && active !== null && (
          <div
            role="tooltip"
            className="pointer-events-none absolute -top-2 z-10 -translate-x-1/2 -translate-y-full rounded-md border border-border bg-surface px-2 py-1 text-xs whitespace-nowrap shadow-sm"
            style={{ left: `${((active + 0.5) / bars.length) * 100}%` }}
          >
            {tip(activeBar)}
          </div>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{first?.label ?? ''}</span>
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={table}
          aria-controls={tableId}
          onClick={() => setTable((t) => !t)}
        >
          {table ? 'Hide table' : 'Show table'}
        </Button>
        <span>{bars.length > 1 ? (last?.label ?? '') : ''}</span>
      </div>
      {table && (
        <div id={tableId} className="max-h-64 overflow-y-auto rounded-lg border border-border">
          <table className="w-full text-sm">
            <caption className="sr-only">{title}</caption>
            <tbody>
              {bars.map((b, i) => (
                <tr key={i} className="border-b border-border last:border-b-0">
                  <th scope="row" className="px-3 py-1.5 text-left font-normal text-muted-foreground">
                    {b.label}
                  </th>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums">{format(b.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </figure>
  );
}

/** The same marks across: one row per item, each a button (the Machines
 * page filters by version with it). */
export function AdminHBars({
  title,
  rows,
  format,
  selected,
  onSelect,
  mark,
}: {
  title: string;
  rows: { key: string; label: string; value: number }[];
  format: (v: number) => string;
  selected?: string | null;
  onSelect?: (key: string) => void;
  /** A note after a row's value ("latest"). */
  mark?: (key: string) => string | null;
}) {
  const max = Math.max(0, ...rows.map((r) => r.value));
  return (
    <ul
      role="list"
      aria-label={chartLabel(
        title,
        rows.map((r) => ({ label: r.label, value: r.value })),
        format,
      )}
      className="flex flex-col gap-1"
    >
      {rows.map((r) => {
        const note = mark?.(r.key) ?? null;
        const on = selected === r.key;
        return (
          <li key={r.key}>
            <button
              type="button"
              aria-pressed={onSelect !== undefined ? on : undefined}
              disabled={onSelect === undefined}
              onClick={() => onSelect?.(r.key)}
              className={cn(
                'grid w-full grid-cols-[7rem_1fr_auto] items-center gap-3 rounded-md px-2 py-1 text-left text-sm transition-colors enabled:cursor-pointer enabled:hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                on && 'bg-muted',
              )}
            >
              <span className="truncate font-mono text-[13px]" title={r.label}>
                {r.label}
              </span>
              <span className="h-3 w-full">
                <span
                  className={cn('block h-3 rounded-r-[4px]', note !== null ? 'bg-brand' : 'bg-foreground/80')}
                  style={{ width: `${max === 0 ? 0 : Math.max(2, (r.value / max) * 100)}%` }}
                />
              </span>
              <span className="flex items-center gap-2 font-mono text-[13px] tabular-nums">
                {format(r.value)}
                {note !== null && <span className="font-sans text-xs text-muted-foreground">{note}</span>}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
