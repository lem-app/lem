// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The engine is the authority (name_taken): these checks only save a round trip, from a possibly
// stale inventory.

import { sanitizeText } from '@lem/runtime/lem-wire.js';
import type { InventorySnapshot } from '@/lib/inventory';

// The wire's `label`: 1 to 64 UTF-8 bytes.
export const LABEL_MAX_BYTES = 64;
export const TERMINAL_NAME = 'shell';

const utf8 = new TextEncoder();
const bytes = (s: string): number => utf8.encode(s).length;
const key = (s: string): string => s.trim().toLowerCase();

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

export function freeName(name: string, taken: readonly string[]): string {
  return isTaken(name, taken) ? nextName(name, taken) : name;
}

// Without what a new machine's name may not have, as Go's PlainLabel: what the wire's `label` refuses,
// and what shows nothing, which could make it read as another. U+2800 is a blank with no such property.
export function plainName(name: string, maxBytes: number): string {
  return sanitizeText(name.replace(/[#\p{Default_Ignorable_Code_Point}\u2800]/gu, ''), maxBytes);
}

export function nameNotPlain(name: string): string | null {
  if (plainName(name, Infinity) === name) return null;
  return 'A name cannot have # or invisible characters.';
}

// The field's maxLength counts UTF-16 units, so a name can pass it and still be too long for the
// wire.
export function nameTooLong(name: string): string | null {
  if (bytes(name.trim()) <= LABEL_MAX_BYTES) return null;
  return `This name is too long: names can be at most ${LABEL_MAX_BYTES} bytes, and some characters take several.`;
}

export function isTaken(name: string, taken: Iterable<string>): boolean {
  const k = key(name);
  for (const t of taken) if (key(t) === k) return true;
  return false;
}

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

export function machineNames(
  machines: readonly { machine_id: string; alias: string; status: string }[],
  exceptId?: string,
): string[] {
  return machines.filter((m) => m.machine_id !== exceptId && m.status !== 'revoked').map((m) => m.alias);
}

export function machineNameTaken(name: string, taken: readonly string[]): string | null {
  if (name.trim() === '' || !isTaken(name, taken)) return null;
  return `You already have a machine named ${name.trim()}.`;
}

export function nameTaken(kind: 'terminal' | 'app', name: string, taken: readonly string[]): string | null {
  if (name.trim() === '' || !isTaken(name, taken)) return null;
  const noun = kind === 'terminal' ? 'a terminal' : 'an app';
  return `This machine already has ${noun} named ${name.trim()}. Try ${nextName(name, taken)}.`;
}
