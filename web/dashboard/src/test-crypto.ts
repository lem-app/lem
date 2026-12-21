// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/** WebCrypto completes on the real event loop in its own time: a fake or hand-moved clock does
 * not wait for it, and a fixed few real turns are outlasted on a loaded runner. So its calls are
 * counted, and a test waits, on the real clock, until none is left running. One count for the
 * worker: a file that loads this module again finds the calls already counted. */

const realTimeout = globalThis.setTimeout;
const COUNT = Symbol.for('lem.test.webcrypto.running');
const counted = globalThis as unknown as Record<typeof COUNT, { n: number } | undefined>;
const running =
  counted[COUNT] ??
  (() => {
    const c = { n: 0 };
    counted[COUNT] = c;
    const subtle = crypto.subtle as unknown as Partial<Record<string, (...a: unknown[]) => Promise<unknown>>>;
    for (const k of [
      'sign',
      'verify',
      'digest',
      'generateKey',
      'importKey',
      'exportKey',
      'deriveBits',
      'deriveKey',
      'encrypt',
      'decrypt',
      'wrapKey',
      'unwrapKey',
    ]) {
      const f = subtle[k];
      if (f === undefined) continue;
      subtle[k] = (...a: unknown[]) => {
        c.n++;
        return f.apply(crypto.subtle, a).finally(() => c.n--);
      };
    }
    return c;
  })();

/** How many WebCrypto calls are running now. */
export const cryptoRunning = (): number => running.n;

/** Until no WebCrypto call is running, on the real clock; throws past 10 s. */
export async function cryptoIdle(): Promise<void> {
  for (let i = 0; i < 2000 && running.n > 0; i++) await new Promise((r) => realTimeout(r, 5));
  if (running.n > 0) throw new Error('WebCrypto still running after 10 s');
}
