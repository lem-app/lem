// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The Agent view with two people on one terminal: the owner and a guest who may type. Who wrote a
// message is not known, only where. Alone, every one is the user's own and carries no mark; with
// someone else who may type, every one this page did not send says so. A link to the owner's
// machine is the owner's.

import type { Frame, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, activateFrame, resourceFrame, tab } from '../lib/rt.ts';
import { VIEW_SHARE, openAsViewer } from '../lib/viewer.ts';
import { pressArmed } from '../lib/local-link.ts';
import { agent, layoutButton, says, sent, terminal, units, user } from '../lib/agent.ts';

test.beforeEach(async () => {
  await agent.on();
  await agent.can('send', 'queue', 'interrupt');
});
test.afterEach(() => agent.off());

const field = (f: Frame) => f.locator('.lem-box-field');
const who = (f: Frame) => units(f).locator('.lem-agent-who');
const marked = (f: Frame) => units(f).locator('.lem-agent-who:visible');

async function inView(page: Page, f: Frame): Promise<Frame> {
  await activateFrame(page, f);
  await layoutButton(f, 'Agent').click();
  await expect(field(f)).toBeVisible();
  return f;
}

const owner = async (page: Page) => inView(page, await terminal(page));
async function guest(page: Page): Promise<Frame> {
  await openAsViewer(page, { typist: true });
  const f = await resourceFrame(page, RES.termA);
  await expect(f.locator('.lem-test-rows')).toContainText('$');
  return inView(page, f);
}

const N = 'Not sent from this page';
const NONE = ['', '', '', '', ''];
const NOT_MINE = [N, N, N, '', N];
const NOT_MINE_RELOADED = [N, N, N, N, N];

/** Each user message's mark, '' for none; and only the marked ones are in sight. */
async function expectMarks(f: Frame, marks: readonly string[]): Promise<void> {
  await expect(who(f)).toHaveText([...marks]);
  await expect(marked(f)).toHaveCount(marks.filter((m) => m !== '').length);
}

/** The owner has shared termA with someone who may type; list overrides what the list says of it,
 *  'error' makes the list fail to load. */
async function typistShare(page: Page, list: Record<string, unknown> | 'error' = { typist_connected: true }): Promise<void> {
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    if (!res.ok()) return r.fulfill({ response: res });
    return r.fulfill({ response: res, json: { ...((await res.json()) as Record<string, unknown>), sharing: true } });
  });
  await page.route(`${D}/v1/shares`, (r) =>
    list === 'error'
      ? r.fulfill({ status: 500, json: { code: 'internal', message: 'down' } })
      : r.fulfill({ json: { shares: [{ ...VIEW_SHARE, role: 'terminal.typist', state: 'active', ...list }] } }),
  );
  await page.route(`${D}/v1/shared`, (r) => r.fulfill({ json: { shares: [], invitations_total: 0 } }));
}

const sharedOwner = (list?: Record<string, unknown> | 'error') => async (page: Page) => (await typistShare(page, list), owner(page));

const cases = [
  ['the owner alone', owner, NONE, NONE],
  ['the owner, with a share that may type and nobody has used', sharedOwner({ typist_connected: false }), NONE, NONE],
  ['the owner, after a guest who may type connected', sharedOwner(), NOT_MINE, NOT_MINE_RELOADED],
  ['the owner, after a guest who typed was removed', sharedOwner({ state: 'revoked', typist_connected: true }), NOT_MINE, NOT_MINE_RELOADED],
  ['the owner, with a list that does not say who connected', sharedOwner({}), NOT_MINE, NOT_MINE_RELOADED],
  ['the owner, with a list that could not be read', sharedOwner('error'), NOT_MINE, NOT_MINE_RELOADED],
  ['a guest who may type', guest, NOT_MINE, NOT_MINE_RELOADED],
] as const;

for (const [name, open, labels, reloaded] of cases) {
  test(`${name}: which user messages say they were not sent from this page, before and after a reload`, async ({ page }) => {
    test.fixme(open === guest, 'guests are refused until sharing works with browser keys');
    await agent.session();
    await agent.say(user('u1', 'typed in the terminal'), sent('u2', 'sent from another page'), { ...user('u3', 'from a script'), source: 'other' });
    const f = await open(page);
    await expect(units(f)).toHaveCount(3);
    await expectMarks(f, labels.slice(0, 3));
    // The other person sends the same words as this page has on its way: the first copy back is
    // taken as this page's, as the box takes it.
    await field(f).click();
    await page.keyboard.type('Run it again');
    await page.keyboard.press('Enter');
    await expect(field(f)).toHaveValue('');
    await agent.say(sent('u4', 'Run it again'), says('a1', 'Done.'), sent('u5', 'Run it again'));
    await expect(units(f)).toHaveCount(6);
    await expectMarks(f, labels);
    // The user's own words stand at the right.
    const [list, mine] = await Promise.all([f.locator('.lem-agent-list').boundingBox(), units(f).nth(3).boundingBox()]);
    expect(mine!.x).toBeGreaterThan(list!.x + list!.width / 2);
    // A reload forgets what this page sent.
    await page.reload();
    const g = await resourceFrame(page, RES.termA);
    await expect(units(g)).toHaveCount(6);
    await expectMarks(g, reloaded);
  });
}

test('the owner: messages already drawn are marked once the list says a guest who may type connected', async ({ page }) => {
  let connected = false;
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    if (!res.ok()) return r.fulfill({ response: res });
    return r.fulfill({ response: res, json: { ...((await res.json()) as Record<string, unknown>), sharing: true } });
  });
  await page.route(`${D}/v1/shares`, (r) =>
    r.fulfill({ json: { shares: [{ ...VIEW_SHARE, role: 'terminal.typist', state: 'active', typist_connected: connected }] } }),
  );
  await page.route(`${D}/v1/shared`, (r) => r.fulfill({ json: { shares: [], invitations_total: 0 } }));
  await agent.session();
  await agent.say(user('u1', 'typed in the terminal'), sent('u2', 'sent from another page'));
  const f = await owner(page);
  await expect(units(f)).toHaveCount(2);
  await expectMarks(f, ['', '']);
  // The guest connects: the owner's list says so at its next poll, and nothing is reloaded.
  connected = true;
  await expect(who(f)).toHaveText([N, N], { timeout: 20_000 });
  await expect(marked(f)).toHaveCount(2);
});

test('a send let go of after its answer was lost is not this page’s when the same words come from elsewhere', async ({ page }) => {
  await agent.session();
  await agent.say(user('u1', 'typed in the terminal'));
  await typistShare(page);
  const f = await owner(page);
  await expectMarks(f, [N]);
  await agent.outcome(null);
  const t0 = Date.now();
  await field(f).click();
  await page.keyboard.type('yes');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await agent.actions(t0)).length).toBe(1);
  // The stream is lost before the answer; the send never landed.
  await agent.break('unavailable');
  const row = f.locator('.lem-box-row', { hasText: 'May not have been sent' });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(row).toHaveCount(0);
  await agent.outcome({ ok: true });
  // Another page sends the same words.
  await agent.say(sent('u2', 'yes'));
  await expect(units(f)).toHaveCount(2);
  await expectMarks(f, [N, N]);
});

test('a localhost link in the conversation opens the owner’s app on its port', async ({ page }) => {
  await agent.session();
  await agent.say(says('a1', 'The server is up at http://localhost:8080/admin'));
  const f = await owner(page);
  await f.locator('.lem-agent a', { hasText: 'localhost:8080' }).click();
  // A page of the app: the dashboard asks with the whole address, and nothing opens before the click.
  await expect(page.getByTestId('link-address')).toHaveText('localhost:8080/admin');
  await expect(tab(page, RES.a1)).toHaveCount(0);
  await pressArmed(page);
  // termA's machine serves an app on 8080 (RES.a1): it opens beside the terminal.
  await expect(tab(page, RES.a1)).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByTestId('link-away')).toHaveCount(0);
});

test('a guest’s localhost link says it opens on the owner’s machine only, and gives the guest nothing', async ({ page }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  await agent.session();
  await agent.say(says('a1', 'The server is up at http://localhost:8080/admin'));
  const g = await guest(page);
  await g.locator('.lem-agent a', { hasText: 'localhost:8080' }).click();
  const note = page.getByTestId('link-away');
  await expect(note).toHaveText(/This link opens on the owner's machine only\./);
  await expect(page.getByTestId('link-ask')).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(tab(page, RES.a1)).toHaveCount(0);
  await note.getByRole('button', { name: 'Dismiss' }).click();
  await expect(note).toHaveCount(0);
});
