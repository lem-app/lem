// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-browsers. Three browsers
// of one account linked as a person links them; then Settings, the notice another browser shows
// at its next load, the confirm that names a browser, each machine's answer to the removal (one
// withheld), the removal still unconfirmed in Settings, a machine that answered under another
// list, a removed browser, and a list the account never wrote with its one action.

import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { BETA, addBrowser as add, browserAs, pinOwnMachines } from '../lib/browsers.ts';
import { D, go, setGlobalHooks, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });
// Browsers that hold nothing yet, so each can join the first one's roster.
test.use({ pinned: false });

const OUT = './results/screens/preview';
const WIDTHS = [320, 1280] as const;

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// What the fake machine signs with: its key from the fake host's seed.
function machineKey(id: string) {
  const seed = createHash('sha256').update(`lem-rt-device-${id}`).digest();
  return createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

// A machine's signed head under the account's root at seq, with another hash than the account's
// there: what a machine that took another list says.
function otherAck(machine: string, root: Buffer, seq: number) {
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const id = Buffer.from(machine);
  const rh = randomBytes(32);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(id.length);
  const m = Buffer.concat([Buffer.from('lem-roster-ack-v1\0'), len, id, u32(1), u32(0), root, u32(seq), rh]);
  return { machine_id: machine, rs: seq, rh: rh.toString('base64url'), kv: 1, pn: 0, sig: sign(null, m, machineKey(machine)).toString('base64url') };
}

async function shot(page: Page, name: string, show?: Locator) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 860 });
    if (show !== undefined) await show.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: `${OUT}/browsers-${name}-${width}.png` });
  }
}

test('Browsers: Settings, a new browser at the next load, the confirm, a removed browser', async ({ page, browser }) => {
  await pinOwnMachines(page);
  await signIn(page, 'u1', '/settings');
  const machine = 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA';
  const phone = await browserAs(browser, IPHONE);
  await add(page, phone, machine);
  const mac = await browserAs(browser, MAC);
  await add(page, mac, machine);

  await go(page, '/settings');
  const list = page.getByRole('list', { name: 'Browsers' });
  await expect(list.getByRole('listitem')).toHaveCount(3);
  await shot(page, 'settings', list);

  // The phone, added before the Mac: at its next load it is told.
  await phone.goto(`${D}/machines`);
  const notice = phone.getByRole('status', { name: 'Browser added' });
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await shot(phone, 'notice');

  await notice.getByRole('button', { name: 'Remove' }).click();
  await expect(phone.getByRole('alertdialog')).toBeVisible();
  await shot(phone, 'confirm');
  await setGlobalHooks([`roster-withhold:${BETA}`]);
  try {
    const dialog = phone.getByRole('alertdialog');
    await dialog.getByRole('button', { name: /^Remove / }).click();
    await expect(dialog.getByText('Not reached yet', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByText('Confirmed', { exact: true })).toBeVisible();
    await shot(phone, 'removal-machines');
    await dialog.getByRole('button', { name: 'Done' }).click();
    await go(phone, '/settings');
    const pending = phone.getByTestId('removal-pending');
    await expect(pending).toBeVisible({ timeout: 30_000 });
    await shot(phone, 'removal-pending', pending);
  } finally {
    await setGlobalHooks([]);
  }

  // Beta answers at last, under a list the account never wrote. Its own answer stays withheld.
  await setGlobalHooks([`roster-withhold:${BETA}`]);
  await phone.route(`${D}/v1/roster`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as { entries: string[]; acks?: unknown[] };
    const last = JSON.parse(body.entries.at(-1) as string) as { root: string; seq: number };
    const acks = [...(body.acks ?? []), otherAck(BETA, Buffer.from(last.root, 'base64url'), last.seq)];
    await route.fulfill({ response: res, json: { ...body, acks } });
  });
  await phone.goto(`${D}/settings`);
  const other = phone.getByTestId('removal-other');
  await expect(other).toBeVisible({ timeout: 30_000 });
  await shot(phone, 'removal-other', other);
  await phone.unroute(`${D}/v1/roster`);
  await setGlobalHooks([]);

  // The account's list replaced by one no browser of it wrote: one action, and it works.
  expect((await phone.request.post(`${D}/__rt/roster-forge`)).status()).toBe(204);
  await phone.goto(`${D}/machines`);
  const foreign = phone.getByTestId('roster-state');
  const restore = foreign.getByRole('button', { name: 'Restore your list of browsers' });
  await expect(restore).toBeVisible({ timeout: 30_000 });
  await shot(phone, 'foreign');
  await restore.click();
  await expect(foreign).toBeHidden({ timeout: 30_000 });

  // The Mac, removed: at its next load it says so.
  await mac.goto(`${D}/machines`);
  await expect(mac.getByTestId('roster-state')).toBeVisible({ timeout: 30_000 });
  await shot(mac, 'removed');

  await page.reload();
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await list.getByRole('button', { name: 'Forget' }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await shot(page, 'forget');
});
