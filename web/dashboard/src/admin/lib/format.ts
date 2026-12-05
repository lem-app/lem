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

// How the admin pages write numbers, sizes, times and ids
// (docs/design/admin.md §4.2, §4.3). Times are UTC, always: the operator
// compares them with logs, which are UTC.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pad = (n: number): string => String(n).padStart(2, '0');

/** "2 Dec 2026, 09:14:03 UTC". */
export function utc(ms: number): string {
  const d = new Date(ms);
  const month = MONTHS[d.getUTCMonth()] ?? '';
  return `${d.getUTCDate()} ${month} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
}

/** "4 Dec 14:01:07": the audit log's time column (the header says UTC). */
export function utcShort(ms: number): string {
  const d = new Date(ms);
  const month = MONTHS[d.getUTCMonth()] ?? '';
  return `${d.getUTCDate()} ${month} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** "14:02:10 UTC": when a page was last read. */
export function utcClock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
}

/** "3 min ago", "in 6 d": `ms` relative to `now` (the server's now_ms). */
export function relative(ms: number, now: number): string {
  const diff = Math.round((now - ms) / 1000);
  const s = Math.abs(diff);
  let text: string;
  if (s < 60) return diff >= 0 ? 'just now' : 'in under a minute';
  if (s < 3600) text = `${Math.floor(s / 60)} min`;
  else if (s < 86400) text = `${Math.floor(s / 3600)} h`;
  else text = `${Math.floor(s / 86400)} d`;
  return diff >= 0 ? `${text} ago` : `in ${text}`;
}

/** A duration in seconds as people say it: "10 min", "7 d", "45 s". */
export function duration(seconds: number): string {
  if (seconds % 86400 === 0 && seconds >= 86400) return `${seconds / 86400} d`;
  if (seconds % 3600 === 0 && seconds >= 3600) return `${seconds / 3600} h`;
  if (seconds % 60 === 0 && seconds >= 60) return `${seconds / 60} min`;
  return `${seconds} s`;
}

/** "3 Dec" for a YYYY-MM-DD day. */
export function dayLabel(day: string): string {
  const [, m, d] = day.split('-');
  const month = MONTHS[Number(m) - 1];
  if (month === undefined || d === undefined) return day;
  return `${Number(d)} ${month}`;
}

/** "December 2026" for YYYY-MM; "Dec" with short. */
export function monthLabel(month: string, short = false): string {
  const [y, m] = month.split('-');
  const i = Number(m) - 1;
  const long = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ][i];
  if (long === undefined || y === undefined) return month;
  return short ? long.slice(0, 3) : `${long} ${y}`;
}

/** Bytes in powers of ten, as Lightsail and ADR-0006 count transfer:
 * "0 B", "999 B", "1.2 kB", "182 GB". One decimal under 10. */
export function bytes(n: number): string {
  const units = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];
  let v = Math.max(0, n);
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  if (u === 0) return `${Math.round(v)} B`;
  const text = v < 10 ? v.toFixed(1).replace(/\.0$/, '') : String(Math.round(v));
  return `${text} ${units[u]}`;
}

/** A relay allowance: bytes, or "unlimited" for -1 (any negative). */
export function allowance(n: number): string {
  return n < 0 ? 'unlimited' : bytes(n);
}

/** A count with thousands separators: "1,204". */
export function count(n: number): string {
  return n.toLocaleString('en-US');
}

/** "83%" for a share (1 = 100%). */
export function percent(share: number): string {
  if (!Number.isFinite(share)) return '–';
  const p = share * 100;
  if (p > 0 && p < 1) return '<1%';
  return `${Math.round(p)}%`;
}

/** "u_01JE…Q3": an id's start and end, for tables; the full id goes in a title. */
export function shortId(id: string, head = 7, tail = 2): string {
  if (id.length <= head + tail + 1) return id;
  return `${id.slice(0, head)}…${id.slice(-tail)}`;
}

/** "n thing" or "n things". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}
