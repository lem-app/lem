// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// How to reach the passkeys made in this browser, as it said when it made them. The lock's own history has
// no room for it, so another browser asks without, and nothing is guessed in its place.

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { Created } from './passkey';

const KEY = 'lem.passkey-transports.v1';
const MOST = 32;

type Kept = readonly [id: string, transports: string[]];

const isKept = (v: unknown): v is Kept =>
  Array.isArray(v) &&
  v.length === 2 &&
  typeof v[0] === 'string' &&
  Array.isArray(v[1]) &&
  v[1].every((t) => typeof t === 'string');

function read(): Kept[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? v.filter(isKept) : [];
  } catch {
    return [];
  }
}

const idOf = (b: BufferSource): string =>
  encodeBase64Url(
    ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b),
  );

export function keepTransports(c: PublicKeyCredential): void {
  const transports = (c.response as Partial<AuthenticatorAttestationResponse>).getTransports?.() ?? [];
  if (transports.length === 0) return;
  const id = idOf(c.rawId);
  try {
    const next = [...read().filter(([k]) => k !== id), [id, transports]].slice(-MOST);
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // It is asked for without, as in any other browser.
  }
}

// On the device this browser runs on, as far as it says. What saved the passkey in the browser's place may
// leave out where it was.
export function onThisDevice(c: Created): boolean {
  if (c.authenticatorAttachment != null) return c.authenticatorAttachment === 'platform';
  const { getTransports } = c.response as Partial<AuthenticatorAttestationResponse>;
  return getTransports?.call(c.response).includes('internal') === true;
}

export const madeHere = (id: Uint8Array): boolean => {
  const name = encodeBase64Url(id);
  return read().some(([k]) => k === name);
};

export function withTransports(d: PublicKeyCredentialDescriptor): PublicKeyCredentialDescriptor {
  const id = idOf(d.id);
  const transports = read().find(([k]) => k === id)?.[1];
  return transports === undefined ? d : { ...d, transports: transports as AuthenticatorTransport[] };
}

export const forgetTransports = (): void => localStorage.removeItem(KEY);
