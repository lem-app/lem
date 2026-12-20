// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An answer the control plane relays and must not read: the engine seals it to a P-256 key the
// browser made for this request alone. okm = HKDF-SHA256(ECDH(r, E), salt E ‖ R, info ‖ 0x00 ‖
// key, 44); AES-256-GCM with okm[:32], nonce okm[32:44]. Only info differs between the kinds that
// answer this way, so an answer sealed for one kind never opens as another's.

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { ProblemError, type Api } from './client';
import type { OperationResult, Signaling } from './signaling';
import type { OpError, OperationDoc, ProblemCode } from './types';
import { encodeOperation } from './wire';

const P256_LEN = 65;
const enc = new TextEncoder();

export function subtle(): SubtleCrypto | null {
  return globalThis.crypto?.subtle ?? null;
}

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export async function replyKeyPair(): Promise<{ privateKey: CryptoKey; publicRaw: Uint8Array }> {
  const s = subtle();
  if (s === null) throw new Error('this browser has no Web Crypto here');
  const pair = await s.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicRaw = new Uint8Array(await s.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, publicRaw };
}

export async function openReply(
  info: string,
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
  const salt = concat(ep, publicRaw);
  const okm = new Uint8Array(
    await s.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: concat(enc.encode(info), new Uint8Array([0]), enc.encode(key)),
      },
      hk,
      44 * 8,
    ),
  );
  const aes = await s.importKey('raw', okm.slice(0, 32), 'AES-GCM', false, ['decrypt']);
  return new Uint8Array(await s.decrypt({ name: 'AES-GCM', iv: okm.slice(32, 44) }, aes, ct));
}

export type ReplyOutcome =
  { kind: 'opened'; plain: Uint8Array } | { kind: 'unsupported' } | { kind: 'error'; message: string };

export interface AskOptions {
  info: string;
  doc: (replyKey: string) => OperationDoc;
  // Which refusals mean the machine (or the control plane) does not know the kind at all.
  unsupported: { problem: ReadonlySet<ProblemCode>; result: ReadonlySet<OpError['code']> };
  failed: string;
  signal?: AbortSignal;
  timeoutMs: number;
}

// One request, one fresh reply key, one sealed answer.
export async function askSealed(
  api: Pick<Api, 'createOperation'>,
  signaling: Signaling,
  machineId: string,
  { info, doc: makeDoc, unsupported, failed, signal, timeoutMs }: AskOptions,
): Promise<ReplyOutcome> {
  if (subtle() === null) return { kind: 'unsupported' };
  let pair: Awaited<ReturnType<typeof replyKeyPair>>;
  try {
    pair = await replyKeyPair();
  } catch {
    return { kind: 'unsupported' };
  }
  const doc = makeDoc(encodeBase64Url(pair.publicRaw));
  const request = encodeBase64Url(encodeOperation(doc));
  let off: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    let settle: (m: OperationResult | null) => void = () => {};
    const result = new Promise<OperationResult | null>((resolve) => {
      settle = resolve;
    });
    // Subscribed before the request is sent: a result routed earlier is lost.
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
        if (unsupported.problem.has(e.problem.code)) return { kind: 'unsupported' };
        return { kind: 'error', message: e.problem.title };
      }
      return { kind: 'error', message: 'The machine could not be asked.' };
    }
    const m = await result;
    if (m === null) return { kind: 'error', message: 'No answer from the machine.' };
    if (m.state === 'failed') {
      if (m.error !== undefined && unsupported.result.has(m.error.code)) return { kind: 'unsupported' };
      return { kind: 'error', message: m.error?.message ?? failed };
    }
    if (m.sealed === undefined) return { kind: 'error', message: 'The answer was empty.' };
    const plain = await openReply(info, pair.privateKey, pair.publicRaw, doc.key, decodeBase64Url(m.sealed));
    return { kind: 'opened', plain };
  } catch {
    return { kind: 'error', message: 'The answer could not be read.' };
  } finally {
    off?.();
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
  }
}
