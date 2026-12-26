// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The run's last phase: it removes machine b. Exit status 3 is the one
// lem-engine.service does not restart.

import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from '../lib/fixtures.ts';
import {
  accountMenu,
  D, ENROLL_SESSION, MACHINES, ask, createTerminal, handLine, holdSignaling, log, listAsks, machineId, machines, me, open, resourceFrame, sessionCookie,
  signIn, tab, typeIn,
} from '../lib/lem.ts';

const fresh = async (page: Page) =>
  ((await (await page.request.get(`${D}/v1/me`)).json()) as { step_up_fresh: boolean }).step_up_fresh;

test('the owner removes a machine with a live terminal; the host stops, and enrols again as a new machine', async ({ page, browser, playwright }) => {
  // Up to 4 minutes of it may be waits for two sessions to pass the harness's 1-minute
  // re-authentication window.
  test.setTimeout(540_000);
  await signIn(page);
  await expect.poll(() => fresh(page), { timeout: 2 * 60_000, intervals: [5_000] }).toBe(false);
  const old = await machineId(page, 'b');
  const t = await createTerminal(page, old);
  await open(page, t);
  await typeIn(page, await resourceFrame(page, t), 'echo before-removal\r', 'before-removal');
  const blip = await page.context().newPage();
  const sig = await holdSignaling(blip);
  await blip.goto(D);
  const t2 = await createTerminal(blip, old);
  await open(blip, t2);
  const f2 = await resourceFrame(blip, t2);
  await typeIn(blip, f2, 'echo before-blip\r', 'before-blip');
  const asks: { at: number; status: number }[] = [];
  blip.on('response', (r) => {
    if (r.request().method() !== 'POST' || r.url() !== `${D}/v1/connections`) return;
    if ((r.request().postDataJSON() as { machine_id: string }).machine_id === old) asks.push({ at: r.request().timing().startTime, status: r.status() });
  });
  sig.drop();
  await typeIn(blip, f2, 'echo in-blip\r', 'in-blip');
  const engineLog = log('b-engine.log').length;
  // A new tab, so the terminal's tab stays open.
  const mpage = await page.context().newPage();
  await mpage.goto(`${D}/machines/${old}`);
  const confirm = mpage.getByRole('alertdialog', { name: `Remove ${MACHINES.b}` });
  const press = () => confirm.getByRole('button', { name: `Remove ${MACHINES.b}` }).click();
  await mpage.getByRole('button', { name: 'Remove machine' }).click();
  await expect(confirm).toContainText(MACHINES.b);
  await press();
  await mpage.locator('button[data-sub="alice"]').click();
  // Back from the round trip, the dialog opens again and nothing is removed until it is pressed.
  await expect(confirm).toBeVisible();
  expect((await machines(page)).find((m) => m.machine_id === old)?.status, 'removed without a recent sign-in').toBe('active');
  const start = Date.now();
  await press();
  await expect(mpage).toHaveURL(`${D}/machines`);
  await expect(tab(page, t), 'the terminal outlived the removal').not.toHaveAttribute('data-status', 'open', { timeout: 10_000 });
  console.log(`terminal closed ${Date.now() - start} ms after the removal`);
  // The page in a blip hears nothing from the CP: the engine's exit ends its
  // connection, so this guards the host, not the dashboard's own check.
  await expect(tab(blip, t2), 'the terminal in a signaling blip outlived the removal').not.toHaveAttribute('data-status', 'open', {
    timeout: 20_000,
  });
  console.log(`the terminal in a blip closed ${Date.now() - start} ms after the removal`);
  sig.release();
  // wait-ok: that it does not ask again has no event to wait for.
  await blip.waitForTimeout(5_000);
  const ofList = await listAsks(blip, old);
  expect(asks.filter((a) => !ofList(a.at)), 'a pane asked for the removed machine').toEqual([]);
  // The page may ask once more for the list of the machine's sessions before it hears of the removal.
  expect(asks.length, 'permits asked for the list of the removed machine').toBeLessThanOrEqual(1);
  expect(asks.filter((a) => a.status !== 404), 'a permit was given for the removed machine').toEqual([]);
  await expect(blip.getByRole('alert')).toHaveCount(0);
  await blip.close();
  await expect.poll(() => log('b-engine.log').slice(engineLog), { timeout: 30_000 }).toContain('exited: exit status 3 (status 3)');
  const after = log('b-engine.log').slice(engineLog);
  expect(after).toContain('this machine was removed by its owner');
  expect(after).toContain('not restarting');
  await page.waitForTimeout(3000);
  expect(log('b-engine.log').slice(engineLog).match(/starting \/usr\/local\/bin\/lem engine run/g) ?? [], 'the engine was restarted').toEqual([]);
  const listed = (await machines(page)).find((m) => m.machine_id === old);
  expect(listed?.status).toBe('revoked');
  await mpage.goto(D);
  const dismissed = mpage.getByTestId('machine-notices');
  // One line that names every machine enrolled in this run.
  await expect(dismissed).toContainText(`${MACHINES.b} approved`);
  await dismissed.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dismissed).toHaveCount(0);
  await mpage.reload();
  await expect(accountMenu(mpage)).toBeVisible();
  await expect(dismissed, 'the dismissed banner came back on a reload').toHaveCount(0);
  expect((await me(mpage)).notices ?? []).toEqual([]);
  await ask('reenrol b-engine', 180_000);

  // The enroll phase's session is past the re-authentication window by now
  // (the harness shortens it to 1 minute), so the CP refuses a line until a
  // round trip, which rotates the cookie and keeps the session.
  const staleCtx = await browser.newContext({ storageState: ENROLL_SESSION });
  const sp = await staleCtx.newPage();
  await sp.goto(D);
  await expect.poll(() => fresh(sp), { timeout: 2 * 60_000, intervals: [5_000] }).toBe(false);
  const staleMe = await me(sp);
  const refused = await sp.request.post(`${D}/v1/links`, {
    headers: { Origin: D, 'Lem-User': staleMe.user.id },
    data: { rid: randomBytes(16).toString('base64url') },
  });
  expect(refused.status(), 'a line past the window was not refused').toBe(401);
  expect(((await refused.json()) as { code: string }).code).toBe('reauth_required');
  await sp.goto(`${D}/machines`);
  await sp.getByRole('button', { name: 'Add machine' }).first().click();
  const dialog = sp.getByRole('dialog', { name: 'Add machine' });
  await expect(dialog.getByText('Sign in again to add a machine.')).toBeVisible();
  await expect(dialog.locator('code', { hasText: 'lem1_' }), 'the dialog showed a line past the window').toHaveCount(0);
  const cookieBefore = await sessionCookie(staleCtx);
  await dialog.getByRole('button', { name: "Confirm it's you" }).click();
  await sp.locator('button[data-sub="alice"]').click();
  // Back from the round trip, the dialog opens again with a line.
  const line = dialog.locator('code', { hasText: 'lem1_' });
  await expect(line).toBeVisible();
  expect(await fresh(sp), 'fresh after the round trip').toBe(true);
  expect(await sessionCookie(staleCtx), 'the re-authentication did not rotate the cookie').not.toBe(cookieBefore);
  expect((await me(sp)).session_id, 'the re-authentication kept the session').toBe(staleMe.session_id);
  const oldCookie = await playwright.request.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: { cookie: `__Host-lem_session=${cookieBefore}` } });
  expect((await oldCookie.get(`${D}/v1/me`)).status(), 'the cookie from before the round trip still works').toBe(401);
  await oldCookie.dispose();

  const token = /lem1_[A-Za-z0-9_-]{43}/.exec((await line.textContent()) ?? '')?.[0] ?? '';
  await handLine('b', token);
  await expect(dialog.getByText('Added to your machines')).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => log('b-enroll.log'), { timeout: 60_000 }).toContain('Added to Lem by');
  await expect
    .poll(async () => (await machines(page)).filter((m) => m.alias === MACHINES.b && m.status === 'active' && m.online).map((m) => m.machine_id), { timeout: 90_000 })
    .toHaveLength(1);
  const now = (await machines(page)).find((m) => m.alias === MACHINES.b && m.status === 'active');
  expect(now?.machine_id, 'a new machine, not the removed one').not.toBe(old);

  // A machine added after the dismissal brings the banner back, alone.
  const notices = (await me(page)).notices ?? [];
  expect(notices.map((n) => n.machine_id), 'the machine added after the banner was dismissed has no notice').toEqual([now?.machine_id]);
  const notice = notices[0];
  expect(notice, 'no notice for the machine added').toMatchObject({ kind: 'added', alias: MACHINES.b });
  expect(notice?.network).toBe(`${process.env.LEM_E2E_NET}.0/24`);
  await page.goto(D);
  const banner = page.getByTestId('machine-notices');
  await expect(banner, 'the banner does not show the machine added after it was dismissed').toContainText(`Machine ${MACHINES.b} approved`);
  await expect(banner).toContainText(`from ${notice?.network ?? '?'}`);
  await banner.getByRole('button', { name: 'Review' }).click();
  await expect(page).toHaveURL(`${D}/settings/security`);
  await expect(page.getByRole('list', { name: 'Machine changes' }).getByRole('listitem').filter({ hasText: `Machine ${MACHINES.b} approved` })).toHaveCount(2);
  await staleCtx.close();
});
