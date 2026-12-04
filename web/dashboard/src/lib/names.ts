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

/**
 * Names of terminals, apps and machines. On one machine, a terminal takes
 * no name another of its terminals has, and an app none another of its apps
 * has (outer spaces and case aside), when made or renamed; the same name on
 * two machines is fine, as the machine is always shown beside it. The
 * engine is the authority: it refuses a taken name with the operation
 * error name_taken (ADR-0004 implementation notes, H and R). A machine
 * takes no name another of the user's machines has (the control plane
 * answers alias_taken). The checks here (the dialogs and a pane's `+`)
 * are a courtesy that saves the round trip; they read the inventory, which
 * can be stale, and an older engine does not enforce the rule at all, so a
 * duplicate it made, or one made before the rule, is shown as it is.
 */

import type { InventorySnapshot } from '@/lib/inventory';

/** A label's most, in UTF-8 bytes (the wire's `label`: 1 to 64 bytes). */
export const LABEL_MAX_BYTES = 64;

const utf8 = new TextEncoder();
const bytes = (s: string): number => utf8.encode(s).length;
const key = (s: string): string => s.trim().toLowerCase();

/** `s` cut to at most `max` UTF-8 bytes on a code point, trailing spaces
 * dropped. */
function fit(s: string, max: number): string {
  let out = '';
  let n = 0;
  for (const cp of s) {
    n += bytes(cp);
    if (n > max) break;
    out += cp;
  }
  return out.trimEnd();
}

/**
 * The next free name after `base` (a non-empty name): `base` with any
 * trailing number dropped ("shell 3" is "shell"), itself if no name in
 * `taken` is it, else `base 2`, `base 3`, … the lowest free. Compared
 * trimmed and case-insensitively. Never past LABEL_MAX_BYTES: a long base
 * is shortened, on a code point, to make room for its number.
 */
export function nextName(base: string, taken: Iterable<string>): string {
  const used = new Set<string>();
  for (const t of taken) used.add(key(t));
  const stem = base.trim().replace(/\s+\d+$/, '');
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : ` ${n}`;
    const name = fit(stem, LABEL_MAX_BYTES - bytes(suffix)) + suffix;
    if (!used.has(key(name))) return name;
  }
}

/** What a name field says when `name`, trimmed, is over LABEL_MAX_BYTES of
 * UTF-8 (the field's maxLength counts UTF-16 units, so a name in another
 * script, or with emoji, can pass it and still be too long for the wire);
 * null when it fits. */
export function nameTooLong(name: string): string | null {
  if (bytes(name.trim()) <= LABEL_MAX_BYTES) return null;
  return `This name is too long: names can be at most ${LABEL_MAX_BYTES} bytes, and some characters take several.`;
}

/** `name` is one of `taken` (trimmed, case-insensitive). */
export function isTaken(name: string, taken: Iterable<string>): boolean {
  const k = key(name);
  for (const t of taken) if (key(t) === k) return true;
  return false;
}

/** The names the inventory lists for `kind` on one machine, whatever their
 * state (a stopped terminal keeps its name), but `exceptId`'s (a rename
 * may keep its own name, or recase it). None while the machine's list has
 * not been read: nothing is refused then. */
export function namesOn(
  inv: Pick<InventorySnapshot, 'terminals' | 'apps'>,
  machineId: string,
  kind: 'terminal' | 'app',
  exceptId?: string,
): string[] {
  const entries = kind === 'terminal' ? inv.terminals : inv.apps;
  return entries
    .filter((e) => e.machine.machine_id === machineId && e.item.ref.id !== exceptId)
    .map((e) => e.item.label);
}

/** The names of the user's machines but `exceptId` (removed ones hold no
 * name). */
export function machineNames(
  machines: readonly { machine_id: string; alias: string; status: string }[],
  exceptId: string,
): string[] {
  return machines.filter((m) => m.machine_id !== exceptId && m.status !== 'revoked').map((m) => m.alias);
}

/** What the machine name field says when `name` is another machine's. */
export function machineNameTaken(name: string, taken: readonly string[]): string | null {
  if (name.trim() === '' || !isTaken(name, taken)) return null;
  return `You already have a machine named ${name.trim()}.`;
}

/** What a name field says when `name` is taken on the machine, with a free
 * one to try; null when it is free (or empty). */
export function nameTaken(kind: 'terminal' | 'app', name: string, taken: readonly string[]): string | null {
  if (name.trim() === '' || !isTaken(name, taken)) return null;
  const noun = kind === 'terminal' ? 'a terminal' : 'an app';
  return `This machine already has ${noun} named ${name.trim()}. Try ${nextName(name, taken)}.`;
}
