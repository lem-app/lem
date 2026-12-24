// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a press asks for, as a Change; what a Change that is on its way does, as a screen shows it; and how
// a touch ended, as a screen says it.

import { LockError, same } from './codec';
import type { Chain, Edit } from './chain';
import type { Change, LockView, Outcome, PasskeyView } from './keeper';
import { namesKeyId, sealLabel } from './label';
import { decodeSigned } from './passkey';
import { LockStop } from './stop';
import {
  decodeChange,
  decodeChangeWithPass,
  decodeFirst,
  head,
  isChangeWithPass,
  passIn,
  type Passkey,
  type Trust,
} from './statements';
import { keptTransports } from './transports';

// The head of the state it was made on.
export const madeOn = (signed: Uint8Array): Uint8Array => changeIn(signed).prev;

export const hasPass = (signed: Uint8Array): boolean => isChangeWithPass(decodeSigned(signed).statement);
// The browser key that the pass in it names.
export const passKey = (signed: Uint8Array): Uint8Array => passIn(decodeSigned(signed).statement).browserKey;

export function changeIn(signed: Uint8Array): Trust {
  const { statement } = decodeSigned(signed);
  return isChangeWithPass(statement) ? decodeChangeWithPass(statement).change : decodeChange(statement);
}

// By the state it makes: a machine may hold it with the other of the two signatures that are good.
export async function holdsChange(chain: Chain, signed: Uint8Array): Promise<boolean> {
  const made = await head(changeIn(signed));
  return chain.heads.some((h) => same(h, made));
}

const has = (set: readonly Passkey[], id: Uint8Array) => set.some((q) => same(q.credentialId, id));

// key: what this lock's names are sealed under, or for a lock that has none yet, what they will be. Without
// one an added passkey has no name, and a lock without names stays as it is.
export async function editOf(s: Trust, c: Change, key: Uint8Array | null): Promise<Edit> {
  if ('add' in c || 'rename' in c) return naming(s, c, key);
  if ('remove' in c) return { passkeys: s.passkeys.filter((p) => !same(p.credentialId, c.remove)) };
  return 'signOut' in c ? { signOut: true } : { off: true };
}

const NONE = new Uint8Array(0);

async function naming(
  s: Trust,
  c: Extract<Change, { add: Passkey } | { rename: Uint8Array }>,
  key: Uint8Array | null,
): Promise<Edit> {
  if (s.namesKeyId === undefined && key === null) {
    if ('rename' in c) throw new LockError('names-key');
    return { passkeys: [...s.passkeys, { ...c.add, transports: undefined }] };
  }
  const seal = async (p: Passkey, name: string): Promise<Passkey> => ({
    ...p,
    sealedName: key === null || name === '' ? NONE : await sealLabel(s.lockId, key, p, name),
  });
  const was =
    s.namesKeyId === undefined
      ? s.passkeys.map((p) => ({ ...p, transports: keptTransports(p.credentialId), sealedName: NONE }))
      : s.passkeys;
  const namesKey = s.namesKeyId ?? (await namesKeyId(s.lockId, key ?? NONE));
  if ('add' in c) return { namesKeyId: namesKey, passkeys: [...was, await seal(c.add, c.name)] };
  if (key === null) throw new LockError('names-key');
  if (!has(was, c.rename)) throw new LockError('not-signed');
  const passkeys = was.map((p) => (same(p.credentialId, c.rename) ? seal(p, c.name) : p));
  return { namesKeyId: namesKey, passkeys: await Promise.all(passkeys) };
}

export function kindOf(chain: Chain, pending: Uint8Array): NonNullable<LockView['pending']> {
  const next = changeIn(pending);
  // The chain may have gone on since by another Change.
  const was =
    stateAt(
      chain,
      chain.heads.findIndex((h) => same(h, next.prev)),
    ) ?? chain.state;
  if (!next.locked) return 'off';
  if (was.passkeys.some((p) => !has(next.passkeys, p.credentialId))) return 'remove';
  if (next.passkeys.length > was.passkeys.length) return 'add';
  return same(next.epoch, was.epoch) ? 'rename' : 'signOut';
}

// The state after change number at.
function stateAt(chain: Chain, at: number): Pick<Trust, 'passkeys' | 'epoch'> | null {
  if (at < 0) return null;
  if (at > 0) return changeIn(chain.changes[at - 1] ?? new Uint8Array());
  return { passkeys: decodeFirst(decodeSigned(chain.first).statement).passkeys, epoch: chain.state.lockId };
}

export const passkeysAt = (chain: Chain, at: number): readonly Passkey[] =>
  stateAt(chain, at)?.passkeys ?? [];

export function passkeyViews(
  chain: Chain,
  pending: Uint8Array | null,
  acceptedBy: readonly string[],
  called: (p: Passkey) => Pick<PasskeyView, 'name' | 'was'>,
  // This browser's own, once it was checked.
  pass?: Uint8Array,
): PasskeyView[] {
  const used = pass === undefined ? null : decodeSigned(pass).credentialId;
  const { passkeys } = chain.state;
  const next = pending === null ? passkeys : changeIn(pending).passkeys;
  return [
    ...passkeys.map((p): PasskeyView => {
      const then = next.find((q) => same(q.credentialId, p.credentialId));
      const renamed = then !== undefined && !same(then.sealedName ?? NONE, p.sealedName ?? NONE);
      return {
        ...p,
        ...called(then ?? p),
        state: then === undefined ? 'removing' : renamed ? 'renaming' : 'in',
        acceptedBy,
        usedHere: used !== null && same(used, p.credentialId),
      };
    }),
    ...next
      .filter((p) => !has(passkeys, p.credentialId))
      .map((p): PasskeyView => ({ ...p, ...called(p), state: 'adding', acceptedBy: [], usedHere: false })),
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
  unsaid: 'again',
  'not-signed': 'removed',
  algorithm: 'unsupported',
  'public-key': 'unsupported',
  'no-passkey-stays': 'no-passkey-stays',
  'names-key': 'no-names',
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
