// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { decodeBase64Url as bytes, encodeBase64Url as b64 } from '@lem/runtime/lem-protocol.js';
import { parseStrictJSON, validateType } from '@lem/runtime/lem-wire.js';
import { describe, expect, it } from 'vitest';
import { SCHEMA } from '@/api/wire';
import { openChain } from './chain';

const vectors = JSON.parse(
  readFileSync(new URL('../../../../protocol/lock-messages-v1.json', import.meta.url), 'utf8'),
) as {
  lock_id: string;
  messages: { id: string; type: 'lock_take' | 'lock_report'; ok: boolean; json: string }[];
  chains: { id: string; parts: string[] }[];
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
});
