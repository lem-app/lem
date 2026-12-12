// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// Sharing between Lem users (ADR-0010), from browsers: three people signed
// in at once (lib/people.ts), the owner's machine the owner's only, and a
// terminal shared "Can view" through the dashboard's own pages, watched live
// by the grantee and stopped by the owner. The protocol's flows and refusals
// are the protocol suite's too (e2e/probe/probe_sharing_test.go).

import type { Locator, Page } from '@playwright/test';
import { test, expect, SECURE } from '../lib/people.ts';
import {
  D,
  activateFrame,
  asPage,
  createTerminal,
  go,
  machineId,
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
    expect(theirs.status(), "another person's GET of the owner's machine presence (the probe's SECURE check is the control's)").toBe(404);
  }
});

/** The owner's Share dialog for r, from its pane head (More, Share…). */
async function shareDialog(owner: Page, r: Res): Promise<Locator> {
  await go(owner, '/workspace');
  await workspace(owner).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  await owner.getByRole('menuitem', { name: 'Share…' }).click();
  const d = owner.getByRole('dialog', { name: `Share "${r.label}"` });
  await expect(d).toBeVisible();
  return d;
}

/** The owner's window size the grantee's tab shows, "COLSxROWS" ('' before the first). */
async function viewSize(grantee: Page): Promise<string> {
  const t = (await workspace(grantee).getByTestId('view-size').textContent()) ?? '';
  return /(\d+)×(\d+)$/.exec(t)?.slice(1).join('x') ?? '';
}

test("a terminal shared Can view: the grantee watches it live, read only, at the owner's size, until the owner stops sharing", async ({ people }) => {
  test.setTimeout(300_000);
  const { owner, grantee, stranger } = people;
  const a = await machineId(owner, 'a');
  const r = await createTerminal(owner, a, uniq('view'));

  // The owner invites bob, Can view, by email (a sign-in first if the CP
  // asks: an invitation by email gives access when accepted, ADR-0010 §18);
  // the link is the owner's to send.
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
  expect(link.startsWith(`${D}/i#`), link).toBe(true);
  await expect(created.getByTestId('created-next')).toContainText('They get access as soon as they accept');
  await owner.keyboard.press('Escape');
  await expect(created).toBeHidden();

  // The grantee accepts, and has access at once: no confirm by the owner.
  await grantee.goto(link);
  await expect(grantee.getByText('If you accept, you get access straight away', { exact: false })).toBeVisible();
  await grantee.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(grantee.getByRole('heading', { name: 'You accepted. You have access now.' })).toBeVisible({ timeout: 30_000 });

  // The owner is told, not asked: the share is active, with who accepted.
  const list = await owner.request.get(`${D}/v1/shares`, { headers: await asPage(owner) });
  const shares = ((await list.json()) as { shares: { resource: string; state: string; grantee_name?: string; grantee_email?: string }[] }).shares;
  const made = shares.find((s) => s.resource === r.id);
  expect(made, 'the owner\'s share of the terminal').toMatchObject({ state: 'active', grantee_name: 'Bob', grantee_email: 'bob@lem.test' });
  // And on Home, until dismissed: who joined what.
  await go(owner, '/');
  const joined = owner.getByTestId('joined-notice').getByRole('status').filter({ hasText: r.label });
  await expect(joined).toContainText(`Bob joined ${r.label}`, { timeout: 30_000 });
  await expect(joined).toContainText('(Can view)');
  await joined.getByRole('button', { name: 'Dismiss' }).click();
  await expect(joined).toBeHidden({ timeout: 30_000 });
  await go(owner, '/workspace');
  await expect(tab(owner, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  const mine = await resourceFrame(owner, r);

  // The stranger has nothing of it.
  const theirs = await stranger.request.get(`${D}/v1/shared`, { headers: await asPage(stranger) });
  expect(JSON.stringify(await theirs.json()), `${SECURE} the stranger's Shared with me lists the share`).not.toContain(r.id);

  // The grantee opens it from Shared with me: a view tab, someone else's.
  const permits = permitRequests(grantee);
  await go(grantee, '/shared');
  await grantee.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `Open ${r.label}` }).click({ timeout: 30_000 });
  await expect(grantee).toHaveURL(new RegExp(`^${D}/workspaces?$`));
  await expect(tab(grantee, r)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
  const ws = workspace(grantee);
  await expect(ws.getByTestId('guest-marker')).toHaveText('Shared with you');
  await expect(ws.getByTestId('view-only')).toHaveText('View only');
  const theirsFrame = await resourceFrame(grantee, r);
  // The owner sees who is watching.
  await expect(workspace(owner).getByTestId('shared-line')).toContainText('(viewing)', { timeout: 20_000 });

  // The owner's output, live, in the grantee's view; the owner's window size beside View only.
  const live = uniq('live');
  await typeIn(owner, mine, `echo ${live}\r`, live);
  await expect(theirsFrame.locator('.lem-test-rows')).toContainText(live, { timeout: 20_000 });

  // A program's title, through the engine's real tmux (ADR-0015 §10,
  // accepted 2026-12-10): a hostile one (a bidi override, a Hangul filler, an emoji,
  // 400 more characters) shows on the owner's tab cleaned and cut; never on
  // the guest's, whose machine it is not.
  const mark = uniq('ttl');
  await typeIn(owner, mine, `printf '\\033]2;${mark}\\342\\200\\256 \\343\\205\\244\\360\\237\\237\\242%0400d\\007'; echo set-${mark}\r`, `set-${mark}`);
  await expect(theirsFrame.locator('.lem-test-rows')).toContainText(`set-${mark}`, { timeout: 20_000 });
  const title = paneHead(owner, r).getByTestId('term-title');
  await expect(title).toHaveText(new RegExp(`^${mark} 0+$`), { timeout: 20_000 });
  const shown = (await title.textContent()) ?? '';
  expect(Buffer.byteLength(shown), `${SECURE} the title past 120 bytes`).toBeLessThanOrEqual(120);
  expect(shown, SECURE).not.toMatch(/[‮ㅤ\u{1f7e2}]/u);
  await sleep(2000);
  await expect(workspace(grantee).getByTestId('term-title'), `${SECURE} the owner's title in the guest's chrome`).toHaveCount(0);

  await expect.poll(() => viewSize(grantee), { message: 'the size line' }).toMatch(/^\d+x\d+$/);
  const first = await viewSize(grantee);

  // The grantee types: nothing reaches the owner's terminal.
  const typed = uniq('typed');
  await activateFrame(grantee, theirsFrame);
  await theirsFrame.locator('.xterm').click();
  await grantee.keyboard.type(`echo ${typed}\r`);
  await sleep(3000);
  const after = uniq('after');
  await typeIn(owner, mine, `echo ${after}\r`, after);
  await expect(theirsFrame.locator('.lem-test-rows')).toContainText(after, { timeout: 20_000 });
  expect(await mine.locator('.lem-test-rows').innerText(), `${SECURE} the viewer's keys reached the owner's terminal`).not.toContain(typed);

  // The owner's window gets smaller: the grantee's size line follows.
  await owner.setViewportSize({ width: 860, height: 520 });
  await expect.poll(() => viewSize(grantee), { message: "the size line after the owner's resize", timeout: 20_000 }).not.toBe(first);
  expect(await viewSize(grantee)).toMatch(/^\d+x\d+$/);

  // The owner stops sharing, from the tab: the grantee's view ends within 5 s, and stays ended.
  const before = permits.length;
  await workspace(owner).getByRole('button', { name: `More: ${r.label}`, exact: true }).click();
  await owner.getByRole('menuitem', { name: 'Stop sharing' }).click();
  const end = ws.getByTestId('view-end');
  await expect(end, 'the ended state within 5 s').toBeVisible({ timeout: 5_000 });
  await expect(end).toHaveAttribute('data-reason', 'ended');
  await expect(end).toContainText('The view ended.');
  // Why, from the dashboard's own state: the CP's revoke on the connection,
  // or (when the view's end came first and its attempt is gone) Shared with
  // me, read every 10 s. Then no Try again.
  await expect(end).toHaveText(/^The view ended\.(Your access to this terminal ended\.|"Alice[^"]*" stopped sharing\.)$/, { timeout: 15_000 });
  await expect(end.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await sleep(5000);
  expect(permits.length, `${SECURE} the grantee's tab reconnected after the owner stopped sharing`).toBe(before);
  await expect(end).toBeVisible();
});

test('a link invitation still waits for the owner: accept, then Review and Give access on Home, with a sign-in', async ({ people }) => {
  test.setTimeout(240_000);
  const { owner, grantee } = people;
  const a = await machineId(owner, 'a');
  const r = await createTerminal(owner, a, uniq('link'));

  // The owner makes a link, with no address: whoever has it may accept.
  const d = await shareDialog(owner, r);
  await d.getByRole('radio', { name: /Can view/ }).check({ force: true });
  await d.getByRole('radio', { name: 'Create a link' }).check({ force: true });
  await expect(d.getByTestId('link-hint')).toContainText('You check who it was before they get access.');
  await d.getByRole('button', { name: 'Create link' }).click();
  const created = owner.getByRole('dialog', { name: 'Send this invitation link' });
  const link = await created.getByRole('textbox', { name: 'Invitation link' }).inputValue({ timeout: 30_000 });
  expect(link.startsWith(`${D}/i#`), link).toBe(true);
  await owner.keyboard.press('Escape');
  await expect(created).toBeHidden();

  // The grantee accepts: no access yet, the owner checks who it is.
  await grantee.goto(link);
  await expect(grantee.getByText("checks it's you before you get access", { exact: false })).toBeVisible();
  await grantee.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(grantee.getByRole('heading', { name: /^You accepted\. .+ needs to confirm it's you\.$/ })).toBeVisible({ timeout: 30_000 });
  const pending = await grantee.request.get(`${D}/v1/shared`, { headers: await asPage(grantee) });
  const mine = ((await pending.json()) as { shares: { resource: string; state: string }[] }).shares.find((s) => s.resource === r.id);
  expect(mine?.state, `${SECURE} a link invitation gave access on its acceptance`).toBe('accepted');

  // The owner: Home's notice, Review, Give access; a sign-in if the CP asks
  // for one, which brings the confirmation back; then Give access again.
  await go(owner, '/');
  const waiting = owner.getByTestId('accepted-notice').getByRole('status').filter({ hasText: r.label });
  await expect(waiting).toContainText(`Bob accepted your invitation to ${r.label}`, { timeout: 30_000 });
  await waiting.getByRole('button', { name: 'Review' }).click();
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
