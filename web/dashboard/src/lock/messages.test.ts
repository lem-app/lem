// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { decodeBase64Url as bytes, encodeBase64Url as b64 } from '@lem/runtime/lem-protocol.js';
import { parseStrictJSON, validateType } from '@lem/runtime/lem-wire.js';
import { describe, expect, it } from 'vitest';
import { SCHEMA } from '@/api/wire';
import { wrapNamesKey } from '@/test-lock';
import { openChain } from './chain';
import { openNamesKey } from './label';

const vectors = JSON.parse(
  readFileSync(new URL('../../../../protocol/lock-messages-v1.json', import.meta.url), 'utf8'),
) as {
  lock_id: string;
  messages: { id: string; type: 'lock_take' | 'lock_report'; ok: boolean; json: string }[];
  chains: { id: string; parts: string[] }[];
  machine: { cp_origin: string; machine_id: string; key_version: number };
  names_wrap: {
    operation_secret: string;
    epoch: number;
    lock_id: string;
    wrapped: string;
    names_key: string;
  };
};

const read = (type: string, json: string): unknown => {
  const v = parseStrictJSON(json, SCHEMA.max_depth);
  validateType(SCHEMA, type, v);
  return v;
};

interface Part {
  head: string;
  first?: string;
  genesis?: string;
  changes?: string[];
}

const partOf = (id: string): Part => {
  const m = vectors.messages.find((x) => x.id === id);
  if (!m) throw new Error(`the vectors have no ${id}`);
  return read(m.type, m.json) as Part;
};

describe('what a browser and a machine tell each other of Lock (protocol/lock-messages-v1.json)', () => {
  it.each(vectors.messages.map((m) => [m.id, m] as const))('%s', (_, m) => {
    if (m.ok) expect(() => read(m.type, m.json)).not.toThrow();
    else expect(() => read(m.type, m.json)).toThrow();
  });

  it.each(vectors.chains.map((c) => [c.id, c] as const))('%s: the parts make the chain', async (_, c) => {
    const parts = c.parts.map(partOf);
    const chain = await openChain(bytes(vectors.lock_id), {
      first: bytes(parts[0]?.first ?? ''),
      genesis: bytes(parts[0]?.genesis ?? ''),
      changes: parts.flatMap((p) => p.changes ?? []).map(bytes),
    });
    expect(b64(chain.heads.at(-1) ?? new Uint8Array())).toBe(parts.at(-1)?.head);
    expect(chain.state.seq).toBe(3);
  });

  it('opens the names key a machine gives, for that machine, secret and lock', async () => {
    const { machine: m, names_wrap: w } = vectors;
    const at = {
      cpOrigin: m.cp_origin,
      machineId: m.machine_id,
      keyVersion: m.key_version,
      epoch: w.epoch,
    };
    const secret = await crypto.subtle.importKey('raw', bytes(w.operation_secret), 'HKDF', false, [
      'deriveKey',
    ]);
    const open = async (b = at, id = bytes(w.lock_id)) => {
      const key = await openNamesKey(secret, b, id, bytes(w.wrapped));
      return key === null ? null : b64(key);
    };
    expect(await open()).toBe(w.names_key);
    expect(await open({ ...at, epoch: w.epoch + 1 })).toBeNull();
    expect(await open({ ...at, machineId: 'm_other' })).toBeNull();
    expect(await open(at, new Uint8Array(32))).toBeNull();
    const [nonce, key] = [bytes(w.wrapped).slice(0, 12), bytes(w.names_key)];
    expect(b64(await wrapNamesKey(bytes(w.operation_secret), at, bytes(w.lock_id), key, nonce))).toBe(
      w.wrapped,
    );
  });
});
