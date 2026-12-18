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
