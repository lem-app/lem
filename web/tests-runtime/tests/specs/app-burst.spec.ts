// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An app that loads its code as hundreds of small modules at once (a SvelteKit build) asks for
// more streams than the engine gives one connection: every request must still be answered.

import { expect, test } from '../lib/fixtures.ts';
import { RES, contentFrame, open, signIn } from '../lib/rt.ts';

test("a page's burst of parallel fetches and imports is answered in full, past the engine's stream cap", async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const app = await contentFrame(page, RES.a1);
  const got = await app.evaluate(async () => {
    const run = Math.random().toString(36).slice(2);
    const fetches = Array.from({ length: 200 }, (_, i) =>
      fetch(`/burst/f/${i}?${run}`).then(
        async (r) => (r.ok && (await r.text()) === String(i) ? 'ok' : `status ${r.status}`),
        (e: Error) => `failed: ${e.message}`,
      ),
    );
    const imports = Array.from({ length: 20 }, (_, i) =>
      import(`/burst/m/${i}.js?${run}`).then(
        (m: { default: string }) => (m.default === `${i}.js` ? 'ok' : `module ${m.default}`),
        (e: Error) => `failed: ${e.message}`,
      ),
    );
    return Promise.all([...fetches, ...imports]);
  });
  expect(got).toHaveLength(220);
  const bad = got.map((r, i) => `${i < 200 ? 'fetch' : 'import'} ${i}: ${r}`).filter((r) => !r.endsWith(': ok'));
  expect(bad.length, `requests not answered, the first: ${bad.slice(0, 3).join('; ')}`).toBe(0);
});

// On a slow link a page's answers take seconds each to end, so the requests past the stream cap
// wait their turn in the connection frame longer than the 30 s an answer may take. Waiting for a
// stream is no sign the machine is not answering, as a browser never times out a request still
// waiting for a connection: every one is answered.
test('on a slow link, requests that wait past 30 s for a stream are answered, none given up', async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await open(page, RES.a1);
  const app = await contentFrame(page, RES.a1);
  const got = await app.evaluate(async () => {
    const run = Math.random().toString(36).slice(2);
    const t0 = performance.now();
    const all = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        fetch(`/burst/slow/${i}?${run}`).then(
          async (r) => (r.ok && (await r.text()) === String(i) ? 'ok' : `status ${r.status}`),
          (e: Error) => `failed: ${e.message}`,
        ),
      ),
    );
    return { all, ms: performance.now() - t0 };
  });
  const bad = got.all.map((r, i) => `fetch ${i}: ${r}`).filter((r) => !r.endsWith(': ok'));
  expect(bad.length, `requests not answered, the first: ${bad.slice(0, 3).join('; ')}`).toBe(0);
  // Five rounds of 8 s: the last requests waited over 30 s before their stream opened.
  expect(got.ms).toBeGreaterThan(32_000);
});
