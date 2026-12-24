// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A tab let in by a dashboard that holds a lock. The spec stands in for that dashboard from the point
// where the tab has made its key: it reads what the tab sent and brings the landing itself. The fake
// machine reads no lock, so what is shown here is the way over, what the browser keeps of it, and which
// machine the tab will talk to.

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { D, RES, U1, setGlobalHooks, signIn } from '../lib/rt.ts';
import { confirm, gotoTab, hostOf, live, shellAt, tabRt as rt, tabState, watchFrames, watchRequests } from '../lib/tab-shell.ts';

test.beforeEach(async () => {
  await setGlobalHooks(['own-tab', 'lem-shell']);
  await rt('reset');
});

test.afterEach(async () => {
  await setGlobalHooks([]);
});

const R = RES.termA;
const W = 'AAAAAAAAAAAAAAAAAAAAAA';
// A signed statement's five parts, each at its limit: a pass signed together with the largest Change.
const LARGEST = [16_384, 1_023, 1_024, 4_096, 512];
const ORDINARY = [400, 32, 37, 120, 70];

const prefixed = (b: Buffer | string) => {
  const v = Buffer.from(b);
  return Buffer.concat([Buffer.of(v.length >> 8, v.length & 0xff), v]);
};
const point = () => {
  const { x = '', y = '' } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.of(4), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
};

function handover(tabKey: string, machineKey: string, pass: number[]): string {
  const key = Buffer.from(tabKey, 'base64url');
  const parts = [Buffer.concat(pass.map((n) => prefixed(randomBytes(n)))), key, randomBytes(64)];
  const delegation = Buffer.concat([Buffer.from('lem-lock-delegated-v1\0'), ...parts.map(prefixed)]);
  return Buffer.concat([
    Buffer.from('lem-lock-handover-v1\0'),
    ...[D, U1, R.machine].map(prefixed),
    Buffer.of(0, 0, 0, 1),
    ...[Buffer.from(machineKey, 'base64url'), R.id, 'terminal.attach', key, point(), delegation].map(prefixed),
  ]).toString('base64url');
}

/** The key the control plane names for the machine, as a tab opened without a lock is given it. */
async function namedKey(context: BrowserContext): Promise<string> {
  const p = await context.newPage();
  const answer = p.waitForResponse((r) => new URL(r.url()).pathname === '/__lem/tab/connections' && r.status() === 201);
  await gotoTab(p, `https://${await hostOf(R)}/`);
  await confirm(p);
  const { host_key } = (await (await answer).json()) as { host_key: { pub: string } };
  await p.close();
  return host_key.pub;
}

/** A tab that was asked for a key, and what it sent for it. */
async function asked(context: BrowserContext) {
  await context.addInitScript(() => {
    if (location.pathname.startsWith('/tab/')) (window as unknown as { __rtHash: string }).__rtHash = location.hash;
  });
  const p = await shellAt(context, R, `/__lem/tab/start#w=${W}&k=1`, U1, false);
  await expect(p.getByTestId('own-tab-confirm')).toBeVisible({ timeout: 30_000 });
  const hash = await p.evaluate(() => (window as unknown as { __rtHash: string }).__rtHash);
  const f = new URLSearchParams(hash.slice(1));
  const of = (x: string) => f.get(x) ?? '';
  const [i, b, k, n] = [of('i'), of('b'), of('k'), of('n')];
  const host = await hostOf(R);
  const { code } = (await (await rt('mint', { host, binding: b, open_id: i })).json()) as { code: string };
  return { p, k, n, land: `https://${host}/__lem/tab/land#i=${i}&c=${code}` };
}

const text = (p: Page) => p.getByTestId('tab-lock-down');

test('the largest handover lands, is kept through a reload, and reaches no request, log or frame', async ({ page, context }) => {
  await signIn(page);
  const key = await namedKey(context);
  const { p, k, n, land } = await asked(context);
  const reqs = watchRequests(context);
  const frames = await watchFrames(context);
  const d = handover(k, key, LARGEST);
  expect(d.length).toBeGreaterThan(31_000);
  await gotoTab(p, `${land}&d=${d}&n=${n}`);
  await live(p);
  expect(new URL(p.url()).hash).toBe('');
  await p.reload();
  await live(p);
  const seen = JSON.stringify([
    reqs.map((r) => [r.url().replace(/#.*/, ''), r.headers(), r.postData()]),
    frames,
    await tabState(),
  ]);
  for (const secret of [k, n, d.slice(0, 200)]) expect(seen).not.toContain(secret);
});

test('the machine is held to the key that was handed over, after a reload and a sign-out too', async ({ page, context }) => {
  await signIn(page);
  const { p, k, n, land } = await asked(context);
  // Not the key the control plane will name.
  const { x = '' } = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
  await gotoTab(p, `${land}&d=${handover(k, x, ORDINARY)}&n=${n}`);
  await expect(text(p)).toHaveText("This machine's identity doesn't match. Verify it in Settings, under Lock.", { timeout: 30_000 });
  await p.reload();
  await expect(text(p)).toHaveText("This machine's identity doesn't match. Verify it in Settings, under Lock.", { timeout: 30_000 });
  await rt('end', { host: await hostOf(R), state: 'signed_out' });
  await p.reload();
  await expect(p.getByTestId('tab-ended')).toBeVisible({ timeout: 30_000 });
  const kept = await p.evaluate(
    () =>
      new Promise<{ key: unknown; handover: { delegation: unknown; machineKey: Uint8Array } }>((resolve, reject) => {
        const open = indexedDB.open('lem-tab');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const get = open.result.transaction('current').objectStore('current').get('lock');
          get.onsuccess = () => resolve(get.result);
          get.onerror = () => reject(get.error);
        };
      }).then((h) => ({ key: h.key, delegation: h.handover.delegation, pin: [...h.handover.machineKey] })),
  );
  expect(kept).toEqual({ key: null, delegation: null, pin: [...Buffer.from(x, 'base64url')] });
});

test('a landing that lacks the answer, or brings one with another n, opens nothing', async ({ page, context }) => {
  await signIn(page);
  const key = await namedKey(context);
  for (const answer of [() => '', (k: string) => `&d=${handover(k, key, ORDINARY)}&n=${W}`]) {
    const { p, k, land } = await asked(context);
    const { rows } = await tabState();
    await gotoTab(p, `${land}${answer(k)}`);
    await expect(p.getByTestId('tab-used')).toBeVisible();
    expect((await tabState()).rows, 'the tab was let in').toEqual(rows);
    await p.close();
  }
});

// Screenshots for design review: RT_SCREENS=1 (scripts/preview.sh own-tab-shell-lock).
for (const w of [320, 1280]) {
  test(`a machine with another key at ${w} px, for the picture`, async ({ page, context }) => {
    test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
    await signIn(page);
    const { p, k, n, land } = await asked(context);
    await p.setViewportSize({ width: w, height: w < 600 ? 640 : 800 });
    const { x = '' } = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
    await gotoTab(p, `${land}&d=${handover(k, x, ORDINARY)}&n=${n}`);
    await expect(text(p)).toHaveText("This machine's identity doesn't match. Verify it in Settings, under Lock.", { timeout: 30_000 });
    await p.screenshot({ path: `./results/screens/preview/tab-lock-key-${w}.png` });
  });
}
