// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Every value taken from or posted to the network goes through lem-wire.js and the full schema,
// refusing what the Go decoder refuses, before it is given a TypeScript type.

import schemaJson from '@lem/schema';
import { parseStrictJSON, validate, validateText, type WireContract } from '@lem/runtime/lem-wire.js';
import type { HttpBodies, OperationDoc, SignalingIn, SignalingOut } from './types';

export const SCHEMA: WireContract = schemaJson as unknown as WireContract;
export { WireError } from '@lem/runtime/lem-wire.js';

export function decodeHttp<K extends keyof HttpBodies>(name: K, text: string): HttpBodies[K] {
  validateText(SCHEMA, 'http', name, text);
  return parseStrictJSON(text, SCHEMA.max_depth) as HttpBodies[K];
}

export function reportTokenField(contract: WireContract): string | null {
  const http = (contract as unknown as { channels?: { http?: Record<string, { fields?: object }> } }).channels
    ?.http;
  const fields = http?.['report.create.request']?.fields ?? {};
  for (const f of ['token', 'invitation_token']) if (Object.hasOwn(fields, f)) return f;
  return null;
}

export function encodeHttp(name: string, body: object): string {
  validate(SCHEMA, 'http', name, body);
  return JSON.stringify(body);
}

export function decodeSignaling(text: string): SignalingIn {
  const t = validateText(SCHEMA, 'signaling', null, text);
  if (
    t === 'connection.open' ||
    t === 'connection.answer' ||
    t === 'connection.client_error' ||
    t === 'tab.auth'
  ) {
    throw new Error(`signaling: ${t} is browser to control plane`);
  }
  return parseStrictJSON(text, SCHEMA.max_depth) as SignalingIn;
}

export function encodeSignaling(msg: SignalingOut, id: string): string {
  const full = { v: 1, id, ...msg };
  validate(SCHEMA, 'signaling', null, full);
  return JSON.stringify(full);
}

// notAfter: the time, in ms, after which the machine runs the document no more.
export function encodeOperation(doc: OperationDoc, notAfter: number): Uint8Array {
  const sealed = { ...doc, not_after: notAfter };
  validate(SCHEMA, 'operation', null, sealed);
  return new TextEncoder().encode(JSON.stringify(sealed));
}

// machine.update as an engine too old to seal takes it: in the clear, with no not_after, checked
// at the last version before sealing.
export const LAST_CLEAR_VERSION = 7;

export function encodeClearUpdate(doc: Extract<OperationDoc, { kind: 'machine.update' }>): Uint8Array {
  const clear = { key: doc.key, kind: doc.kind, target: doc.target, args: doc.args };
  validate(SCHEMA, 'operation', null, clear, LAST_CLEAR_VERSION);
  return new TextEncoder().encode(JSON.stringify(clear));
}
