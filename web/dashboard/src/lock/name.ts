// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a person compares a passkey by: the same letters here and where lem prints them on a machine.
// The key is in it, for a credential ID is whatever the one who writes a statement says it is.

import { encodeDomain } from '@lem/runtime/lem-protocol.js';
import { concat, prefixed, sha256, u32 } from './codec';
import type { Passkey } from './statements';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// The first 100 bits.
function short(hash: Uint8Array): string {
  const bits = Array.from(hash, (b) => b.toString(2).padStart(8, '0')).join('');
  const letter = (_: unknown, i: number) => ALPHABET[parseInt(bits.slice(i * 5, i * 5 + 5), 2)];
  const s = Array.from({ length: 20 }, letter).join('');
  return [0, 4, 8, 12, 16].map((at) => s.slice(at, at + 4)).join('-');
}

export const passkeyCode = async (
  p: Pick<Passkey, 'credentialId' | 'algorithm' | 'publicKey'>,
): Promise<string> =>
  short(
    await sha256(
      concat(
        encodeDomain('lem-lock-passkey-name-v1'),
        prefixed(p.credentialId),
        u32(p.algorithm >>> 0),
        prefixed(p.publicKey),
      ),
    ),
  );
