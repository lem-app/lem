// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The transfer tests' byte stream: xorshift32 as little-endian words, the
// same generator as e2e/testapp/main.go. The browser runs its own copy
// (a page.evaluate body cannot import), written out in baseline.spec.ts.

import { createHash } from 'node:crypto';

export function xorshiftSha256(seed: number, size: number): string {
  const h = createHash('sha256');
  const buf = Buffer.alloc(1 << 20);
  let x = seed >>> 0;
  for (let left = size; left > 0; left -= buf.length) {
    const n = Math.min(buf.length, left);
    for (let i = 0; i < n; i += 4) {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      buf.writeUInt32LE(x, i);
    }
    h.update(buf.subarray(0, n));
  }
  return h.digest('hex');
}
