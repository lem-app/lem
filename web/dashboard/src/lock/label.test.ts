// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { decodeBase64Url as bytes, encodeBase64Url as b64 } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { isLabel, namesKeyId, openLabel, sameLabel, sealLabel, tidyLabel } from './label';

const vectors = JSON.parse(
  readFileSync(new URL('../../../../protocol/lock-names-v1.json', import.meta.url), 'utf8'),
) as {
  names_key: { lock_id: string; key: string; id: string };
  sealed: {
    id: string;
    credential_id: string;
    algorithm: number;
    public_key: string;
    sealed_name: string;
    name: string;
  }[];
  labels: { id: string; name: string; good: boolean }[];
};

const lockId = bytes(vectors.names_key.lock_id);
const key = bytes(vectors.names_key.key);

describe('what the owner calls a passkey (protocol/lock-names-v1.json)', () => {
  it('names the key', async () => expect(b64(await namesKeyId(lockId, key))).toBe(vectors.names_key.id));

  it.each(vectors.sealed.map((v) => [v.id, v] as const))('opens %s', async (_, v) => {
    const p = {
      credentialId: bytes(v.credential_id),
      algorithm: v.algorithm,
      publicKey: bytes(v.public_key),
      sealedName: bytes(v.sealed_name),
    };
    expect(await openLabel(lockId, key, p)).toBe(v.name);
    if (v.name !== '')
      expect(await sealLabel(lockId, key, p, v.name, p.sealedName.slice(0, 12))).toEqual(p.sealedName);
  });

  it.each(vectors.labels.map((v) => [v.id, v] as const))('judges %s', async (_, v) => {
    expect(isLabel(v.name)).toBe(v.good);
    const p = { credentialId: new Uint8Array(16), algorithm: -7, publicKey: new Uint8Array(91) };
    if (!v.good) await expect(sealLabel(lockId, key, p, v.name)).rejects.toMatchObject({ code: 'labels' });
  });

  it('keeps what is typed in one form', () => {
    expect(tidyLabel('  Cafe\u0301\u00a0  Mac ')).toBe('Caf\u00e9 Mac');
    expect(tidyLabel(' \u3000 ')).toBe('');
  });

  it('takes two that look the same for one', () => {
    expect(sameLabel('Mac · Brave', 'mac ·\u00a0brave')).toBe(true);
    expect(sameLabel('Mac', 'Mac\u3164')).toBe(true);
    expect(sameLabel('Mac', 'Mac 2')).toBe(false);
  });
});
