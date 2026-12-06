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
 * app.discover (ADR-0004 §4.4): which loopback ports a machine could
 * serve as an app now, asked only when the owner opens Connect an app or
 * presses refresh. The answer travels through the control plane, which
 * must not read it: each request carries a fresh P-256 public key
 * (reply_key), the engine seals its answer to it, and only this page,
 * holding the non-extractable private key, opens it. Nothing is kept.
 *
 *   Z      = ECDH(r, E)
 *   okm    = HKDF-SHA256(Z, salt = E ‖ R, info = "lem-app-discover-v1" ‖ 0x00 ‖ key, 44 bytes)
 *   answer = AES-256-GCM-Open(okm[:32], nonce okm[32:44], sealed[65:])
 *
 * The opened answer is checked against the contract (app_discovery) before
 * it is given a type. Its titles are text a local program chose: the
 * dialog renders them as text only.
 */

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { parseStrictJSON, validateType } from '@lem/runtime/lem-wire.js';
import { opKey } from '@/lib/ids';
import { ProblemError, type Api } from './client';
import type { OperationResult, Signaling } from './signaling';
import type { OperationDoc, ProblemCode } from './types';
import { encodeOperation, SCHEMA } from './wire';

/** One port the machine could serve (schema discovered_listener). */
export interface DiscoveredListener {
  port: number;
  addr: '127.0.0.1' | '::1';
  foreign: boolean;
  uid?: number;
  user?: string;
  process?: string;
  title?: string;
}

/** app.discover's answer (schema app_discovery). */
export interface AppDiscovery {
  v: 1;
  listeners: DiscoveredListener[];
  truncated: boolean;
}

export type DiscoverOutcome =
  | { kind: 'listed'; discovery: AppDiscovery }
  /** The engine or the control plane does not do app.discover: the dialog
   * is shown as before, with the port field alone. */
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string };

export const DISCOVER_INFO = 'lem-app-discover-v1';
const P256_LEN = 65;
/** wire.MaxDiscoveryBytes: the opened answer's cap. */
const MAX_ANSWER_BYTES = 56 << 10;
const DISCOVER_TIMEOUT_MS = 20_000;

const enc = new TextEncoder();

function subtle(): SubtleCrypto | null {
  return globalThis.crypto?.subtle ?? null;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** A fresh key pair for one request: the private key cannot be exported. */
export async function discoverKeyPair(): Promise<{ privateKey: CryptoKey; publicRaw: Uint8Array }> {
  const s = subtle();
  if (s === null) throw new Error('this browser has no Web Crypto here');
  const pair = await s.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicRaw = new Uint8Array(await s.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, publicRaw };
}

/** Opens a sealed answer with the request's private key; throws when it
 * does not open (another key, another operation key, a changed byte). */
export async function openDiscovery(
  privateKey: CryptoKey,
  publicRaw: Uint8Array,
  key: string,
  sealed: Uint8Array,
): Promise<Uint8Array> {
  const s = subtle();
  if (s === null) throw new Error('this browser has no Web Crypto here');
  if (sealed.length < P256_LEN + 16) throw new Error('the answer is too short');
  const ep = sealed.slice(0, P256_LEN);
  const ct = sealed.slice(P256_LEN);
  const e = await s.importKey('raw', ep, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const z = await s.deriveBits({ name: 'ECDH', public: e }, privateKey, 256);
  const hk = await s.importKey('raw', z, 'HKDF', false, ['deriveBits']);
  const info = concat(enc.encode(DISCOVER_INFO), concat(new Uint8Array([0]), enc.encode(key)));
  const okm = new Uint8Array(
    await s.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: concat(ep, publicRaw), info }, hk, 44 * 8),
  );
  const aes = await s.importKey('raw', okm.slice(0, 32), 'AES-GCM', false, ['decrypt']);
  return new Uint8Array(await s.decrypt({ name: 'AES-GCM', iv: okm.slice(32, 44) }, aes, ct));
}

/** The opened bytes as a checked AppDiscovery; throws WireError or Error. */
export function decodeDiscovery(plain: Uint8Array): AppDiscovery {
  if (plain.length > MAX_ANSWER_BYTES) throw new Error('the answer is over its cap');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(plain);
  const v = parseStrictJSON(text, SCHEMA.max_depth);
  validateType(SCHEMA, 'app_discovery', v);
  return v as AppDiscovery;
}

export function appDiscover(machineId: string, replyKey: string): OperationDoc {
  return {
    kind: 'app.discover',
    key: opKey(),
    target: { kind: 'machine', id: machineId },
    args: { reply_key: replyKey },
  };
}

/** The refusals that mean the machine or its control plane has no app.discover. */
const UNSUPPORTED: ReadonlySet<ProblemCode> = new Set<ProblemCode>([
  'engine_outdated',
  'bad_request',
  'not_found',
]);

/**
 * Asks the machine once. A refusal of the request itself is 'unsupported'
 * when it means app.discover is not there (engine_outdated: the session
 * has no app discovery; bad_request: a control plane older than
 * app.discover, which does not know the kind; not_found) and an error
 * otherwise, never retried: the owner presses refresh. Nothing is sent
 * after `signal` aborts.
 */
export async function discoverApps(
  api: Api,
  signaling: Signaling,
  machineId: string,
  { signal, timeoutMs = DISCOVER_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<DiscoverOutcome> {
  if (subtle() === null) return { kind: 'unsupported' };
  let pair: Awaited<ReturnType<typeof discoverKeyPair>>;
  try {
    pair = await discoverKeyPair();
  } catch {
    return { kind: 'unsupported' };
  }
  const doc = appDiscover(machineId, encodeBase64Url(pair.publicRaw));
  const request = encodeBase64Url(encodeOperation(doc));
  let off: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    let settle: (m: OperationResult | null) => void = () => {};
    const result = new Promise<OperationResult | null>((resolve) => {
      settle = resolve;
    });
    // Subscribed before the request is sent: a result routed before is lost.
    off = signaling.onOperation(doc.key, (m) => {
      if (m.machine_id === machineId && (m.state === 'succeeded' || m.state === 'failed')) settle(m);
    });
    timer = setTimeout(() => settle(null), timeoutMs);
    onAbort = () => settle(null);
    signal?.addEventListener('abort', onAbort);
    await signaling.ready();
    if (signal?.aborted) return { kind: 'error', message: 'Cancelled.' };
    try {
      const { key } = await api.createOperation(machineId, request);
      if (key !== doc.key)
        return { kind: 'error', message: 'The control plane answered for another request.' };
    } catch (e) {
      if (e instanceof ProblemError) {
        if (UNSUPPORTED.has(e.problem.code)) return { kind: 'unsupported' };
        return { kind: 'error', message: e.problem.title };
      }
      return { kind: 'error', message: 'The machine could not be asked.' };
    }
    const m = await result;
    if (m === null) return { kind: 'error', message: 'No answer from the machine.' };
    if (m.state === 'failed') {
      if (m.error?.code === 'not_found') return { kind: 'unsupported' };
      return { kind: 'error', message: m.error?.message ?? 'The machine could not list its ports.' };
    }
    if (m.sealed === undefined) return { kind: 'error', message: 'The answer was empty.' };
    const plain = await openDiscovery(pair.privateKey, pair.publicRaw, doc.key, decodeBase64Url(m.sealed));
    return { kind: 'listed', discovery: decodeDiscovery(plain) };
  } catch {
    return { kind: 'error', message: 'The answer could not be read.' };
  } finally {
    off?.();
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
  }
}
