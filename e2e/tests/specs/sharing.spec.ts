// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../lib/people.ts';
import {
  D,
  activateFrame,
  asPage,
  createTerminal,
  go,
  machineId,
  openActivity,
  permitRequests,
  resourceFrame,
  sleep,
  paneHead,
  tab,
  typeIn,
  uniq,
  workspace,
  type Res,
} from '../lib/lem.ts';

// A guest holds no browser key, so a machine refuses to grant a share and admits no guest: the
// tests that need a guest to connect wait for sharing with browser keys, and the one after them
// shows the refusal.
const GUESTS_REFUSED = 'guests are refused until sharing works with browser keys';

test('three people sign in at once, each with sharing\'s lists, and the machine stays the owner\'s', async ({ people }) => {
  const { owner, grantee, stranger, ids } = people;
  expect(new Set([ids.owner, ids.grantee, ids.stranger]).size).toBe(3);
  for (const p of [owner, grantee, stranger]) {
    const shares = await p.request.get(`${D}/v1/shares`, { headers: await asPage(p) });
    expect(shares.status(), 'GET /v1/shares: sharing is on in e2e/config/control.json').toBe(200);
    const shared = await p.request.get(`${D}/v1/shared`, { headers: await asPage(p) });
    expect(shared.status()).toBe(200);
  }
  const a = await machineId(owner, 'a');
  const mine = await owner.request.get(`${D}/v1/machines/${a}/presence`, { headers: await asPage(owner) });
  expect(mine.status()).toBe(200);
  expect(((await mine.json()) as { online: boolean }).online).toBe(true);
  for (const p of [grantee, stranger]) {
    const theirs = await p.request.get(`${D}/v1/machines/${a}/presence`, { headers: await asPage(p) });
    expect(theirs.status(), "another person's GET of the owner's machine presence (the probe checks the control itself)").toBe(404);
  }
});

async function shareDialog(owner: Page, r: Res): Promise<Locator> {
  await go(owner, '/workspace');
  await workspace(owner).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  await owner.getByRole('menuitem', { name: 'Share…' }).click();
  const d = owner.getByRole('dialog', { name: `Share "${r.label}"` });
  await expect(d).toBeVisible();
  return d;
}

/** "COLSxROWS", or '' before the first size arrives. */
async function viewSize(grantee: Page): Promise<string> {
  const t = (await workspace(grantee).getByTestId('view-size').textContent()) ?? '';
  return /(\d+)×(\d+)$/.exec(t)?.slice(1).join('x') ?? '';
}

test("a terminal shared Can view: the grantee watches it live, read only, at the owner's size, until the owner stops sharing", async ({ people }) => {
  test.fixme(true, GUESTS_REFUSED);
  test.setTimeout(300_000);
  const { owner, grantee, stranger } = people;
  const a = await machineId(owner, 'a');
  const r = await createTerminal(owner, a, uniq('view'));

  // The CP may ask for a fresh sign-in first: an email invitation gives
  // access as soon as it is accepted.
  const d = await shareDialog(owner, r);
  await d.getByRole('radio', { name: /Can view/ }).check({ force: true });
  await d.getByRole('textbox', { name: 'Email' }).fill('bob@lem.test');
  await expect(d).toContainText('They get access as soon as they accept.');
  await d.getByRole('button', { name: 'Invite' }).click();
  const created = owner.getByRole('dialog', { name: 'Send this link to bob@lem.test' });
  const idp = owner.locator('button[data-sub="alice"]');
  await expect(created.or(idp)).toBeVisible({ timeout: 30_000 });
  if (await idp.isVisible()) {
    await idp.click();
    const resumed = owner.getByRole('dialog', { name: `Share "${r.label}"` });
    await expect(resumed.getByTestId('share-resumed')).toBeVisible({ timeout: 30_000 });
    await expect(resumed.getByRole('textbox', { name: 'Email' })).toHaveValue('bob@lem.test');
    await resumed.getByRole('button', { name: 'Invite' }).click();
  }
  const link = await created.getByRole('textbox', { name: 'Invitation link' }).inputValue({ timeout: 30_000 });
  expect(link.startsWith(`${D}/i/shr_`) && link.includes('#'), link).toBe(true);
  await expect(created.getByTestId('created-next')).toContainText('They get access as soon as they accept');
  await owner.keyboard.press('Escape');
  await expect(created).toBeHidden();

  await grantee.goto(link);
  await expect(grantee.getByText('If you accept, you get access straight away', { exact: false })).toBeVisible();
  await grantee.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(grantee.getByRole('heading', { name: 'You accepted. You have access now.' })).toBeVisible({ timeout: 30_000 });

  const list = await owner.request.get(`${D}/v1/shares`, { headers: await asPage(owner) });
  const shares = ((await list.json()) as { shares: { resource: string; state: string; grantee_name?: string; grantee_email?: string }[] }).shares;
  const made = shares.find((s) => s.resource === r.id);
  expect(made, 'the owner\'s share of the terminal').toMatchObject({ state: 'active', grantee_name: 'Bob', grantee_email: 'bob@lem.test' });
  await go(owner, '/');
  // Home has no notice of its own: the join is in Activity, and Stop sharing one menu from it.
  const joined = (await openActivity(owner))
    .getByRole('list', { name: 'Recent' })
    .getByRole('button')
    .filter({ hasText: `Bob now has access to ${r.label}` });
  await joined.click({ timeout: 30_000 });
  const access = owner.getByRole('dialog', { name: `Share "${r.label}"` });
  await access.getByRole('button', { name: 'More: Bob' }).click();
  await expect(owner.getByRole('menuitem', { name: 'Stop sharing' })).toBeVisible();
  await owner.keyboard.press('Escape');
  await owner.keyboard.press('Escape');
  await expect(access).toBeHidden();
  await go(owner, '/workspace');
  await expect(tab(owner, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  const mine = await resourceFrame(owner, r);

  const theirs = await stranger.request.get(`${D}/v1/shared`, { headers: await asPage(stranger) });
  expect(JSON.stringify(await theirs.json()), "the stranger's Shared with me lists the share").not.toContain(r.id);

  const permits = permitRequests(grantee);
  await go(grantee, '/shared');
  await grantee.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `Open ${r.label}` }).click({ timeout: 30_000 });
  await expect(grantee).toHaveURL(new RegExp(`^${D}/workspaces?(?:/|$)`));
  await expect(tab(grantee, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  const ws = workspace(grantee);
  await expect(ws.getByTestId('guest-marker')).toHaveText('Shared with you');
  await expect(ws.getByTestId('view-only')).toHaveText('View only');
  const theirsFrame = await resourceFrame(grantee, r);
  await expect(workspace(owner).getByTestId('shared-line')).toContainText('(viewing)', { timeout: 20_000 });

  const live = uniq('live');
  await typeIn(owner, mine, `echo ${live}\r`, live);
  await expect(theirsFrame.locator('.lem-test-rows')).toContainText(live, { timeout: 20_000 });

  // A hostile title (bidi override, Hangul filler, emoji, 400 more characters)
  // must show cleaned and cut on the owner's tab, and never on the guest's.
  const mark = uniq('ttl');
  await typeIn(owner, mine, `printf '\\033]2;${mark}\\342\\200\\256 \\343\\205\\244\\360\\237\\237\\242%0400d\\007'; echo set-${mark}\r`, `set-${mark}`);
  await expect(theirsFrame.locator('.lem-test-rows')).toContainText(`set-${mark}`, { timeout: 20_000 });
  const title = paneHead(owner, r).getByTestId('term-title');
  await expect(title).toHaveText(new RegExp(`^${mark} 0+$`), { timeout: 20_000 });
  const shown = (await title.textContent()) ?? '';
  expect(Buffer.byteLength(shown), 'the title past 120 bytes').toBeLessThanOrEqual(120);
  expect(shown).not.toMatch(/[‮ㅤ\u{1f7e2}]/u);
  await sleep(2000);
  await expect(workspace(grantee).getByTestId('term-title'), "the owner's title in the guest's chrome").toHaveCount(0);

  await expect.poll(() => viewSize(grantee), { message: 'the size line' }).toMatch(/^\d+x\d+$/);
  const first = await viewSize(grantee);

  const typed = uniq('typed');
  await activateFrame(grantee, theirsFrame);
  await theirsFrame.locator('.xterm').click();
  await grantee.keyboard.type(`echo ${typed}\r`);
  await sleep(3000);
  const after = uniq('after');
  await typeIn(owner, mine, `echo ${after}\r`, after);
  await expect(theirsFrame.locator('.lem-test-rows')).toContainText(after, { timeout: 20_000 });
  expect(await mine.locator('.lem-test-rows').innerText(), "the viewer's keys reached the owner's terminal").not.toContain(typed);

  await owner.setViewportSize({ width: 860, height: 520 });
  await expect.poll(() => viewSize(grantee), { message: "the size line after the owner's resize", timeout: 20_000 }).not.toBe(first);
  expect(await viewSize(grantee)).toMatch(/^\d+x\d+$/);

  const before = permits.length;
  await workspace(owner).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  await owner.getByRole('menuitem', { name: 'Stop sharing' }).click();
  const end = ws.getByTestId('view-end');
  await expect(end, 'the ended state within 5 s').toBeVisible({ timeout: 5_000 });
  await expect(end).toHaveAttribute('data-reason', 'ended');
  await expect(end).toContainText('The view ended.');
  // The reason comes from the CP's revoke on the connection or, when the view
  // ended first, from Shared with me, which is read every 10 s.
  await expect(end).toHaveText(/^The view ended\.(Your access to this terminal ended\.|"Alice[^"]*" stopped sharing\.)$/, { timeout: 15_000 });
  await expect(end.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await sleep(5000);
  expect(permits.length, "the grantee's tab reconnected after the owner stopped sharing").toBe(before);
  await expect(end).toBeVisible();
});

test('a link invitation still waits for the owner: accept, then Review in Activity and Give access, with a sign-in', async ({ people }) => {
  test.fixme(true, GUESTS_REFUSED);
  test.setTimeout(240_000);
  const { owner, grantee } = people;
  const a = await machineId(owner, 'a');
  const r = await createTerminal(owner, a, uniq('link'));

  const d = await shareDialog(owner, r);
  await d.getByRole('radio', { name: /Can view/ }).check({ force: true });
  await d.getByRole('radio', { name: 'Create a link' }).check({ force: true });
  await expect(d.getByTestId('link-hint')).toContainText('You check who it was before they get access.');
  await d.getByRole('button', { name: 'Create link' }).click();
  const created = owner.getByRole('dialog', { name: 'Send this invitation link' });
  const link = await created.getByRole('textbox', { name: 'Invitation link' }).inputValue({ timeout: 30_000 });
  expect(link.startsWith(`${D}/i/shr_`) && link.includes('#'), link).toBe(true);
  await owner.keyboard.press('Escape');
  await expect(created).toBeHidden();

  await grantee.goto(link);
  await expect(grantee.getByText("checks it's you before you get access", { exact: false })).toBeVisible();
  await grantee.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(grantee.getByRole('heading', { name: /^You accepted\. .+ needs to confirm it's you\.$/ })).toBeVisible({ timeout: 30_000 });
  const pending = await grantee.request.get(`${D}/v1/shared`, { headers: await asPage(grantee) });
  const mine = ((await pending.json()) as { shares: { resource: string; state: string }[] }).shares.find((s) => s.resource === r.id);
  expect(mine?.state, 'a link invitation gave access on its acceptance').toBe('accepted');

  // A sign-in, if the CP asks for one, brings the confirmation back.
  await go(owner, '/');
  const waiting = (await openActivity(owner))
    .getByRole('list', { name: 'Needs you' })
    .getByRole('listitem')
    .filter({ hasText: `Bob accepted your invitation to ${r.label}` });
  await waiting.getByRole('button', { name: 'Review' }).click({ timeout: 30_000 });
  const confirm = owner.getByRole('dialog', { name: 'Give access?' });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('bob@lem.test');
  await confirm.getByTestId('give-access').click();
  const given = owner.getByRole('dialog', { name: 'Access given' });
  const idp = owner.locator('button[data-sub="alice"]');
  await expect(given.or(idp)).toBeVisible({ timeout: 30_000 });
  if (await idp.isVisible()) {
    await idp.click();
    const again = owner.getByRole('dialog', { name: 'Give access?' });
    await expect(again).toBeVisible({ timeout: 30_000 });
    await again.getByTestId('give-access').click();
  }
  await expect(given).toBeVisible({ timeout: 30_000 });

  const after = await grantee.request.get(`${D}/v1/shared`, { headers: await asPage(grantee) });
  const now = ((await after.json()) as { shares: { resource: string; state: string }[] }).shares.find((s) => s.resource === r.id);
  expect(now?.state, "the share after the owner's Give access").toBe('active');
});

test('while guests hold no browser key: an invitation accepted gives no access, and the guest asks for no connection', async ({ people }) => {
  const { owner, grantee } = people;
  const a = await machineId(owner, 'a');
  const r = await createTerminal(owner, a, uniq('refused'));
  const d = await shareDialog(owner, r);
  await d.getByRole('radio', { name: /Can view/ }).check({ force: true });
  await d.getByRole('textbox', { name: 'Email' }).fill('bob@lem.test');
  await d.getByRole('button', { name: 'Invite' }).click();
  const created = owner.getByRole('dialog', { name: 'Send this link to bob@lem.test' });
  const idp = owner.locator('button[data-sub="alice"]');
  await expect(created.or(idp)).toBeVisible({ timeout: 30_000 });
  if (await idp.isVisible()) {
    await idp.click();
    const resumed = owner.getByRole('dialog', { name: `Share "${r.label}"` });
    await expect(resumed.getByTestId('share-resumed')).toBeVisible({ timeout: 30_000 });
    await resumed.getByRole('button', { name: 'Invite' }).click();
  }
  const link = await created.getByRole('textbox', { name: 'Invitation link' }).inputValue({ timeout: 30_000 });
  await owner.keyboard.press('Escape');

  const permits = permitRequests(grantee);
  await grantee.goto(link);
  await grantee.getByRole('button', { name: 'Accept', exact: true }).click();
  // The machine refused to grant it, so the share ended as it was accepted.
  await expect(grantee.getByRole('heading', { name: /^You accepted\./ })).toBeVisible({ timeout: 30_000 });
  await expect(grantee.getByRole('heading', { name: 'You accepted. You have access now.' })).toHaveCount(0);
  const list = await owner.request.get(`${D}/v1/shares`, { headers: await asPage(owner) });
  const made = ((await list.json()) as { shares: { resource: string; state: string; end_reason?: string }[] }).shares.find((s) => s.resource === r.id);
  expect(made, "the owner's share of the terminal").toMatchObject({ state: 'ended', end_reason: 'resource_gone' });
  await go(grantee, '/shared');
  await expect(grantee.getByRole('button', { name: `Open ${r.label}` })).toHaveCount(0);
  // wait-ok: the assertion is that no permit is asked for, which has no event to wait for.
  await sleep(2000);
  expect(permits, 'the guest asked for a connection').toEqual([]);
});
