// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-lock-verify
// Lock was on and is off again, and the one machine answers under another key than this browser knows it by.

import { createCipheriv, createECDH, createHash, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import type { Page, WebSocketRoute } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { DAY, keep, made, now, passkey } from '../lib/lock-history.ts';
import { D, U1, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest();
const str16 = (s: string) => Buffer.concat([Buffer.of(s.length >> 8, s.length & 0xff), Buffer.from(s)]);
const domain = (tag: string) => Buffer.from(`${tag}\0`);
const point = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return e;
};
const machine = generateKeyPairSync('ed25519');
const pub = (machine.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(-32);
const sealTo = point().getPublicKey();

/** A machine's signed answer that it has no lock, as docs/protocol/lock.md writes it. */
function answer(id: string, request: Buffer) {
  const binding = Buffer.concat([str16(D), str16(id), Buffer.of(0, 0, 0, 1)]);
  const once = request.subarray(0, 65);
  const e = point();
  const info = Buffer.concat([domain('lem-lock-answer-v1'), binding, once, e.getPublicKey()]);
  const key = Buffer.from(hkdfSync('sha256', e.computeSecret(once), Buffer.alloc(0), info, 32));
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const plain = JSON.stringify({ state: 'off', key: sealTo.toString('base64url'), reads: 2 });
  const sealed = Buffer.concat([e.getPublicKey(), iv, c.update(plain), c.final(), c.getAuthTag()]);
  const message = Buffer.concat([domain('lem-lock-report-v1'), binding, sha256(request), sha256(sealed)]);
  return { sealed: sealed.toString('base64url'), sig: sign(null, message, machine.privateKey).toString('base64url') };
}

async function world(page: Page): Promise<void> {
  let socket: WebSocketRoute | null = null;
  await page.routeWebSocket(/\/v1\/signaling/, (ws) => {
    ws.connectToServer();
    socket = ws;
  });
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...((await res.json()) as object), lock: true } });
  });
  let id = '';
  await page.route(`${D}/v1/machines?*`, async (r) => {
    const res = await r.fetch();
    const { machines } = (await res.json()) as { machines: { machine_id: string }[] };
    id = machines[0]?.machine_id ?? '';
    await r.fulfill({ response: res, json: { machines: [{ ...machines[0], online: true }] } });
  });
  await page.route(`${D}/v1/locks`, async (r) => {
    const { machine_id, key, request } = r.request().postDataJSON() as Record<'machine_id' | 'key' | 'request', string>;
    await r.fulfill({ status: 202, json: { key, host_key: { pub: pub.toString('base64url'), key_version: 1 } } });
    const at = '0123456789ABCDEFGHJKMNPQRS';
    const said = answer(machine_id, Buffer.from(request, 'base64url'));
    socket?.send(JSON.stringify({ v: 1, id: at, type: 'lock.result', machine_id, key, ...said }));
  });
  await signIn(page);
  await expect.poll(() => id).not.toBe('');
  const start = [passkey('fbfc3007-154e-4ecc-8c0b-6e020557d7bd', now() - 9 * DAY)];
  const m = made(start, ['off']);
  await keep(page, m, null);
  // What it knows of the machine from then: another key than the one that answers now.
  await page.evaluate(
    async ({ account, id, lockId, lockKey, head }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('lem-lock', 1);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const tx = db.transaction(['machines'], 'readwrite');
      const known = {
        account, machineId: id, machineKey: crypto.getRandomValues(new Uint8Array(32)), keyVersion: 1,
        lockKey: new Uint8Array(lockKey), state: 'off', lockId: new Uint8Array(lockId),
        head: new Uint8Array(head), at: Math.floor(Date.now() / 1000) - 60, reads: 2,
      };
      tx.objectStore('machines').put(known, [account, id]);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      db.close();
      localStorage.setItem(`lem.lock.v1:${account}`, 'off');
    },
    { account: U1, id, lockId: m.chain.lockId, lockKey: [...sealTo], head: [...Buffer.from(m.heads[1] ?? '', 'base64url')] },
  );
}

for (const [width, height] of [
  [320, 720],
  [390, 844],
  [1280, 800],
] as const)
  test(`Turn on Lock and Verify at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await world(page);
    await page.goto(`${D}/settings/lock`);
    await page.getByRole('button', { name: 'Turn on Lock' }).click();
    await expect(page.getByText('Verify this machine first.')).toBeVisible({ timeout: 30_000 });
    await page.screenshot({ path: `./results/screens/preview/lock-verify-dialog-${width}.png` });
    await page.getByRole('dialog').getByText('Close', { exact: true }).click();
    await expect(page.getByRole('button', { name: /^Verify / })).toBeVisible();
    await page.waitForTimeout(400); // wait-ok: screenshots only
    await page.screenshot({ path: `./results/screens/preview/lock-verify-settings-${width}.png` });
    await page.getByRole('button', { name: /^Verify / }).click();
    await page.waitForTimeout(400); // wait-ok: screenshots only
    await page.screenshot({ path: `./results/screens/preview/lock-verify-code-${width}.png` });
  });
