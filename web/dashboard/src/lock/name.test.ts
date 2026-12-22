// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { decodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { passkeyCode } from './name';

interface Vector {
  id: string;
  credential_id: string;
  algorithm: number;
  public_key: string;
  name: string;
}

const { passkeys } = JSON.parse(
  readFileSync(new URL('../../../../protocol/lock-names-v1.json', import.meta.url), 'utf8'),
) as { passkeys: Vector[] };

describe('the code of a passkey (protocol/lock-names-v1.json)', () => {
  it('has vectors', () => expect(passkeys.length).toBeGreaterThan(3));
  for (const v of passkeys)
    it(v.id, async () => {
      const p = {
        credentialId: decodeBase64Url(v.credential_id),
        algorithm: v.algorithm,
        publicKey: decodeBase64Url(v.public_key),
      };
      expect(await passkeyCode(p)).toBe(v.name);
    });
});
