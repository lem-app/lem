// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The passkeys made in this browser and how to reach them, for a lock whose own history has no room for
// that yet. Another browser asks without, and nothing is guessed in its place.

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { mustWrite, read, write } from './local';
import type { Created } from './passkey';
import { TRANSPORTS, type Passkey } from './statements';

const KEY = 'lem.passkey-transports.v1';
const MOST = 32;

type Kept = readonly [id: string, transports: string[]];

const isKept = (v: unknown): v is Kept =>
  Array.isArray(v) &&
  v.length === 2 &&
  typeof v[0] === 'string' &&
  Array.isArray(v[1]) &&
  v[1].every((t) => typeof t === 'string');

function kept(): Kept[] {
  return read(KEY, [], (text) => {
    const v: unknown = JSON.parse(text ?? '[]');
    return Array.isArray(v) ? v.filter(isKept) : [];
  });
}

const idOf = (b: BufferSource): string =>
  encodeBase64Url(
    ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b),
  );

// One that this page does not know is left out: no text of a browser's own is ever signed.
export const transportBits = (names: readonly string[]): number =>
  TRANSPORTS.reduce((bits, name, i) => (names.includes(name) ? bits | (1 << i) : bits), 0);

export const transportNames = (bits: number): string[] =>
  TRANSPORTS.filter((_, i) => (bits & (1 << i)) !== 0);

export function keepTransports({
  credentialId,
  transports = 0,
}: Pick<Passkey, 'credentialId' | 'transports'>): void {
  if (transports === 0) return;
  const id = idOf(credentialId);
  const next = [...kept().filter(([k]) => k !== id), [id, transportNames(transports)]].slice(-MOST);
  // Where that fails it is asked for without, as in any other browser.
  write(KEY, JSON.stringify(next));
}

// On the device this browser runs on, as far as it says. What saved the passkey in the browser's place may
// leave out where it was.
export function onThisDevice(c: Created): boolean {
  if (c.authenticatorAttachment != null) return c.authenticatorAttachment === 'platform';
  const { getTransports } = c.response as Partial<AuthenticatorAttestationResponse>;
  return getTransports?.call(c.response).includes('internal') === true;
}

export const keptTransports = (credentialId: BufferSource): number =>
  transportBits(kept().find(([k]) => k === idOf(credentialId))?.[1] ?? []);

export const madeHere = (credentialId: BufferSource): boolean => {
  const id = idOf(credentialId);
  return kept().some(([k]) => k === id);
};

export const forgetTransports = (): void => mustWrite(KEY, null);
