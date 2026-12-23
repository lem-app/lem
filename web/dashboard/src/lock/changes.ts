// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a press asks for, as a Change; what a Change that is on its way does, as a screen shows it; and how
// a touch ended, as a screen says it.

import { LockError, same } from './codec';
import type { Chain, Edit } from './chain';
import type { Change, LockView, Outcome, PasskeyView } from './keeper';
import { decodeSigned } from './passkey';
import { LockStop } from './stop';
import {
  decodeChange,
  decodeChangeWithPass,
  decodeFirst,
  isChangeWithPass,
  type Passkey,
  type Trust,
} from './statements';

// The head of the state it was made on.
export const madeOn = (signed: Uint8Array): Uint8Array => changeIn(signed).prev;

export const hasPass = (signed: Uint8Array): boolean => isChangeWithPass(decodeSigned(signed).statement);

export function changeIn(signed: Uint8Array): Trust {
  const { statement } = decodeSigned(signed);
  return isChangeWithPass(statement) ? decodeChangeWithPass(statement).change : decodeChange(statement);
}

const has = (set: readonly Passkey[], id: Uint8Array) => set.some((q) => same(q.credentialId, id));

export function editOf(s: Trust, c: Change): Edit {
  if ('add' in c) return { passkeys: [...s.passkeys, c.add] };
  if ('remove' in c) return { passkeys: s.passkeys.filter((p) => !same(p.credentialId, c.remove)) };
  return 'signOut' in c ? { signOut: true } : { off: true };
}

export function kindOf(chain: Chain, pending: Uint8Array): NonNullable<LockView['pending']> {
  const next = changeIn(pending);
  if (!next.locked) return 'off';
  if (chain.state.passkeys.some((p) => !has(next.passkeys, p.credentialId))) return 'remove';
  return next.passkeys.length > chain.state.passkeys.length ? 'add' : 'signOut';
}

// The passkeys of the state after change number at.
export const passkeysAt = (chain: Chain, at: number): readonly Passkey[] =>
  at < 0
    ? []
    : at === 0
      ? decodeFirst(decodeSigned(chain.first).statement).passkeys
      : changeIn(chain.changes[at - 1] ?? new Uint8Array()).passkeys;

export function passkeyViews(
  chain: Chain,
  pending: Uint8Array | null,
  acceptedBy: readonly string[],
): PasskeyView[] {
  const { passkeys } = chain.state;
  const next = pending === null ? passkeys : changeIn(pending).passkeys;
  return [
    ...passkeys.map((p): PasskeyView => ({
      ...p,
      state: has(next, p.credentialId) ? 'in' : 'removing',
      acceptedBy,
    })),
    ...next
      .filter((p) => !has(passkeys, p.credentialId))
      .map((p): PasskeyView => ({ ...p, state: 'adding', acceptedBy: [] })),
  ];
}

const NAMES: Record<string, Outcome> = {
  NotAllowedError: 'declined',
  AbortError: 'declined',
  NotSupportedError: 'unsupported',
  SecurityError: 'unsupported',
  ConstraintError: 'no-screen-lock',
};
const MAKING: typeof NAMES = { ...NAMES, NotAllowedError: 'not-made', AbortError: 'not-made' };

const CODES: Partial<Record<LockError['code'], Outcome>> = {
  'other-passkey': 'other-passkey',
  // A passkey that says no lock at all is none of this lock's.
  'lock-id': 'other-passkey',
  'not-signed': 'removed',
  algorithm: 'unsupported',
  'public-key': 'unsupported',
  'no-passkey-stays': 'no-passkey-stays',
};

// What went wrong at the touch is an outcome. Anything else is thrown as it is.
export async function attempt(fn: () => Promise<void>, names = NAMES): Promise<Outcome> {
  try {
    await fn();
    return 'done';
  } catch (e) {
    const known =
      e instanceof LockError ? CODES[e.code] : e instanceof DOMException ? names[e.name] : undefined;
    if (known === undefined) throw e;
    return known;
  }
}

export const making = (fn: () => Promise<void>): Promise<Outcome> => attempt(fn, MAKING);

// What is written after the touch. A store fails with the names a dialog fails with, and would be taken for
// one that was closed.
export async function saved<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof LockError || e instanceof LockStop) throw e;
    throw new LockStop('unsaved');
  }
}
