// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The answer is sealed to this request's key (./reply.ts). Titles are a local program's text:
// render as text only.

import { parseStrictJSON, validateType } from '@lem/runtime/lem-wire.js';
import { opKey } from '@/lib/ids';
import type { Api } from './client';
import { askSealed, openReply, replyKeyPair } from './reply';
import type { Signaling } from './signaling';
import type { OpError, OperationDoc, ProblemCode } from './types';
import { SCHEMA } from './wire';

export interface DiscoveredListener {
  port: number;
  addr: '127.0.0.1' | '::1';
  foreign: boolean;
  uid?: number;
  user?: string;
  process?: string;
  title?: string;
}

export interface AppDiscovery {
  v: 1;
  listeners: DiscoveredListener[];
  truncated: boolean;
}

export type DiscoverOutcome =
  { kind: 'listed'; discovery: AppDiscovery } | { kind: 'unsupported' } | { kind: 'error'; message: string };

export const DISCOVER_INFO = 'lem-app-discover-v1';
// Must match wire.MaxDiscoveryBytes.
const MAX_ANSWER_BYTES = 56 << 10;
const DISCOVER_TIMEOUT_MS = 20_000;

export const discoverKeyPair = replyKeyPair;

export function openDiscovery(
  privateKey: CryptoKey,
  publicRaw: Uint8Array,
  key: string,
  sealed: Uint8Array,
): Promise<Uint8Array> {
  return openReply(DISCOVER_INFO, privateKey, publicRaw, key, sealed);
}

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

const UNSUPPORTED = {
  problem: new Set<ProblemCode>(['engine_outdated', 'bad_request', 'not_found']),
  result: new Set<OpError['code']>(['not_found']),
};

export async function discoverApps(
  api: Api,
  signaling: Signaling,
  machineId: string,
  { signal, timeoutMs = DISCOVER_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<DiscoverOutcome> {
  const out = await askSealed(api, signaling, machineId, {
    info: DISCOVER_INFO,
    doc: (replyKey) => appDiscover(machineId, replyKey),
    unsupported: UNSUPPORTED,
    failed: 'The machine could not list its ports.',
    signal,
    timeoutMs,
  });
  if (out.kind !== 'opened') return out;
  try {
    return { kind: 'listed', discovery: decodeDiscovery(out.plain) };
  } catch {
    return { kind: 'error', message: 'The answer could not be read.' };
  }
}
