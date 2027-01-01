// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The names typed in `lem connect`: a service's own, and what a machine calls the one that has it.

const TYPED_MAX = 31;
const TYPED = /^[a-z0-9][a-z0-9-]{0,30}$/;

export const isTyped = (name: string): boolean => TYPED.test(name);

// The first of name, name-2, name-3 and so on that is not taken.
export function freeTyped(name: string, isTaken: (name: string) => boolean): string {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : `-${n}`;
    const out = name.slice(0, TYPED_MAX - suffix.length) + suffix;
    if (!isTaken(out)) return out;
  }
}

export function typedMachine(alias: string): string {
  const name = alias
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, TYPED_MAX)
    .replace(/-+$/, '');
  return name === '' ? 'machine' : name;
}

export interface TypedPair {
  machine: string;
  service: string;
}

export function typedPair(label: string | null | undefined): TypedPair | null {
  const [machine = '', service = '', ...more] = (label ?? '').split('/');
  return more.length === 0 && isTyped(machine) && isTyped(service) ? { machine, service } : null;
}

export const connectCommand = ({ machine, service }: TypedPair): string =>
  `lem connect ${service} ${machine}`;
