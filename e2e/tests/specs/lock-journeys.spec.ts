// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Lock as a person meets it: the real control plane, engines and passkey prompts, nothing faked
// between them. What the machines hold is asked of the machines (lem lock status, the engine's log),
// not of the screen. The control plane here is the honest one: but for the landing forged below, what
// a lying one could do is for the unit tests and the engine's.

import { appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { test as base, expect } from '../lib/fixtures.ts';
import {
  D,
  allOnline,
  ask,
  asPage,
  createTerminal,
  go,
  log,
  machineId,
  machines,
  open,
  openActivity,
  openFromMachine,
  openSettings,
  originOf,
  paneMenuItem,
  resourceFrame,
  showPane,
  signIn,
  signOut,
  tab,
  typeIn,
  uniq,
  workspace,
  MACHINES,
  type MachineName,
  type Person,
  type Res,
} from '../lib/lem.ts';
import { addMachines, lockOf, lockStatus, unlockAt } from '../lib/lock.ts';
import { Device, holdTouch, type Credential } from '../lib/passkeys.ts';
import { picture } from '../lib/pictures.ts';
import { hookContext } from '../lib/term-hook.ts';

// The parts of the dashboard these journeys go through, each until it is there.
const THERE = { screens: false, tabs: false, shares: false, passkeys: false, lost: false };
const WAITS = {
  screens: "waits for Lock's screens: turning it on, unlocking a browser, turning it off",
  tabs: 'waits for own tabs under Lock',
  shares: 'waits for shares under Lock',
  passkeys: 'waits for the list of passkeys',
  lost: 'waits for the way back when every passkey is lost',
};

/** What the journey's own account asked of its machines, in all its browsers. */
interface Asked {
  browsers: number;
  at: number[];
  refused: string[];
}

interface Seat {
  context: BrowserContext;
  page: Page;
  device: Device;
}

// How many accounts are taken. In a file: after a test that failed, Playwright goes on in a new process.
const TAKEN = join(tmpdir(), 'lem-lock-owners');

const test = base.extend<{ owner: Person; seat: (who?: Person) => Promise<Seat>; asked: Asked }>({
  asked: async ({}, use) => {
    const asked: Asked = { browsers: 0, at: [], refused: [] };
    await use(asked);
    const most = Math.max(0, ...asked.at.map((t) => asked.at.filter((u) => u > t - 60_000 && u <= t).length));
    // For a person: how near one person's browsers come to the 60 a minute that the control plane takes.
    console.log(
      `asked: ${asked.at.length} in ${asked.browsers} browsers, at most ${most} in a minute, ` +
        `${asked.refused.length} refused (${test.info().title})`,
    );
  },
  // The account each journey has to itself, with the three machines added to it anew.
  owner: async ({ browser }: { browser: Browser }, use) => {
    appendFileSync(TAKEN, '.');
    const who: Person = `owner-${readFileSync(TAKEN, 'utf8').length}`;
    await ask('reenrol all', 180_000);
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, who);
    await addMachines(page);
    await context.close();
    await use(who);
  },
  // A browser of its own, signed in, on a device with no passkey yet.
  seat: async ({ browser, owner, asked }, use) => {
    const made: BrowserContext[] = [];
    await use(async (who = owner) => {
      const context = await browser.newContext();
      made.push(context);
      if (who === owner) {
        asked.browsers++;
        const counted = (method: string, url: string) =>
          method === 'POST' && /\/v1\/(locks|secrets|operations)$/.test(url);
        context.on('request', (q) => {
          if (counted(q.method(), q.url())) asked.at.push(Date.now());
        });
        context.on('response', (r) => {
          if (r.status() === 429) asked.refused.push(new URL(r.url()).pathname);
        });
      }
      await hookContext(context);
      const page = await context.newPage();
      const device = await Device.of(context);
      await signIn(page, who);
      return { context, page, device };
    });
    await Promise.all(made.map((c) => c.close()));
  },
});

const locks = (m: MachineName, want: Awaited<ReturnType<typeof lockOf>>) =>
  expect.poll(() => lockOf(m), { timeout: 60_000, message: `the lock of machine ${m}` }).toBe(want);

/** Machine m's row in Settings, with where its lock stands. */
const lockRow = (page: Page, m: MachineName): Locator =>
  page.getByRole('list', { name: 'Machines and Lock' }).getByRole('listitem').filter({ hasText: MACHINES[m] });

// What a machine says now: one that is silent reads "Did not answer. Before: Locked".
const LOCKED = /^(?!.*(No answer|Did not answer)).*Locked/s;

const lockSection = (page: Page): Locator => page.getByRole('region', { name: 'Lock', exact: true });

/**
 * TEMPORARY: the person comes back to this window, from the machine they have just started. Without it
 * the page never learns that the machine is there, for it reads its list again only on focus, and
 * Playwright's pages never lose that. It goes once the page reads the list by itself while it waits for
 * a machine: then these journeys must pass with nobody coming back.
 */
const comeBack = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));

/** Machine m's row, until it says so, with the person looking in now and then. */
const rowSays = (page: Page, m: MachineName, what: string) =>
  expect
    .poll(
      async () => {
        await comeBack(page);
        return lockRow(page, m).innerText();
      },
      { timeout: 90_000, intervals: [1_000], message: `the row of machine ${m}` },
    )
    .toContain(what);

/** pictured: takes the pictures of the way there too. */
async function turnOn({ page, device }: Seat, { pictured = false } = {}): Promise<void> {
  const shoot = (state: string, tall = false) => (pictured ? picture(page, state, { tall }) : undefined);
  await openSettings(page);
  await expect(lockSection(page).getByRole('button', { name: 'Turn on Lock' })).toBeVisible();
  await shoot('settings-off', true);
  await lockSection(page).getByRole('button', { name: 'Turn on Lock' }).click();
  await expect(page.getByRole('region', { name: 'Machines to lock' })).toBeVisible({ timeout: 60_000 });
  await shoot('turn-on-machines');
  // Two presses, a touch each: the passkey is made, then used once. Nothing is locked before that.
  await page.getByRole('dialog', { name: 'Turn on Lock' }).getByRole('button', { name: 'Create passkey' }).click();
  const created = page.getByRole('dialog', { name: 'Passkey created' });
  await expect(created).toBeVisible({ timeout: 30_000 });
  await shoot('turn-on-second-touch');
  await created.getByRole('button', { name: 'Use passkey' }).click();
  const done = page.getByRole('dialog', { name: /^Lock/ }).getByRole('button', { name: 'Done' });
  await expect(done).toBeVisible({ timeout: 60_000 });
  await shoot('turn-on-done');
  await done.click();
  await expect(lockSection(page).getByRole('button', { name: 'Turn off' })).toBeVisible({ timeout: 60_000 });
  const made = await device.passkeys();
  expect(made, 'one passkey made').toHaveLength(1);
  // Lem's own choice: one made for a parent domain could be asked for by any page under it.
  expect(made[0]?.rpId, 'the host the passkey is for').toBe('app.lem.test');
}

const unlockCard = (page: Page): Locator => page.getByTestId('unlock-card').first();
const unlockButton = (page: Page): Locator => unlockCard(page).getByRole('button', { name: /^Unlock/ });

/** A press that does not unlock: the card says so and stays. */
async function unlockFails(page: Page): Promise<void> {
  await unlockButton(page).click();
  await expect(unlockCard(page).getByRole('alert')).toBeVisible({ timeout: 30_000 });
}

async function unlock({ page, device }: Seat): Promise<void> {
  const before = device.signed;
  await go(page, '/');
  await unlockButton(page).click();
  await expect(unlockButton(page)).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => device.signed - before, { message: 'one touch for every machine' }).toBe(1);
}

/**
 * Unlocks a browser that never met the lock. It hears of it from the first machine it opens, and shows
 * a Home like any other until then: every journey that takes this for granted does so here.
 */
async function unlockAnew(seat: Seat, t: Res): Promise<void> {
  await openFromMachine(seat.page, t);
  await expect(unlockCard(seat.page)).toBeVisible({ timeout: 60_000 });
  await unlock(seat);
}

const codeOf = async (m: MachineName) => /^ {2}machine key: +(\S+)$/m.exec((await lockStatus(m)).text)?.[1] ?? '';

/** Machine m's code, read at the machine, entered in its row. wrong: another machine's is tried first. */
async function verify(page: Page, m: MachineName, { wrong }: { wrong?: MachineName } = {}): Promise<void> {
  const row = lockRow(page, m);
  const code = await codeOf(m);
  expect(code).not.toBe('');
  await row.getByRole('button', { name: /^Verify / }).click();
  const dialog = page.getByRole('dialog', { name: /^Verify/ });
  await expect(dialog).toContainText('lem lock status');
  await picture(page, 'verify');
  expect(await dialog.innerText(), 'the page shows the code it expects').not.toContain(code);
  if (wrong !== undefined) {
    await dialog.getByLabel('Machine key', { exact: true }).fill(await codeOf(wrong));
    await dialog.getByRole('button', { name: 'Verify' }).click();
    await expect(dialog).toBeVisible();
    await expect(row).toContainText('Not verified');
    expect(await lockOf(m), 'a wrong code locked the machine').toBe('off');
    // Nor is the key kept: after a reload the browser still has no reason to believe it.
    await page.reload();
    await expect(row).toContainText('Not verified', { timeout: 60_000 });
    await expect(row.getByRole('button', { name: /^Lock( |$)/ })).toHaveCount(0);
    await row.getByRole('button', { name: /^Verify / }).click();
  }
  await dialog.getByLabel('Machine key', { exact: true }).fill(code);
  await dialog.getByRole('button', { name: 'Verify' }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

/** What machine m's engine has let in or refused from now on. */
function door(m: MachineName) {
  const from = log(`${m}-engine.log`).length;
  const since = () => log(`${m}-engine.log`).slice(from);
  return {
    refused: () =>
      expect
        .poll(since, { timeout: 60_000, message: `machine ${m} refused the browser` })
        .toMatch(/answer refused: lock: |secret request \S+: refused: lock: |operation \S+: refused: lock: /),
    letNobodyIn: () => expect(since(), `machine ${m} let a browser in`).not.toMatch(/admission: .*: admitted$/m),
  };
}

const said = async (m: MachineName, what: string) =>
  new RegExp(`^ {2}${what}: +(\\S+)`, 'm').exec((await lockStatus(m)).text)?.[1] ?? '';
const lockId = (m: MachineName) => said(m, 'lock');
const head = (m: MachineName) => said(m, 'state');

/**
 * The machines are asked before one can be made, and that waits its turn: of what may be asked in a minute,
 * turning Lock on has just used a good part.
 */
const createPasskey = (page: Page) =>
  page
    .getByRole('dialog', { name: 'Add passkey' })
    .getByRole('button', { name: 'Create passkey' })
    .click({ timeout: 70_000 });

/**
 * Adds a passkey in Settings with `by`, one the lock has already, and gives the new one back: a device
 * holds one passkey of a lock, so the new one is some other device's. This one is left with `by`.
 */
async function addPasskey({ page, device }: Seat, by: Credential): Promise<Credential> {
  await openSettings(page);
  await page.getByRole('button', { name: 'Add passkey', exact: true }).click();
  // One that holds a passkey of the lock makes no other.
  await device.drop();
  await createPasskey(page);
  const made = page.getByRole('dialog', { name: 'Passkey made' });
  await expect(made).toBeVisible({ timeout: 30_000 });
  await picture(page, 'passkey-made');
  await expect.poll(async () => (await device.passkeys()).length).toBe(1);
  const [added] = await device.passkeys();
  if (added === undefined) throw new Error('no passkey made');
  await device.drop();
  await device.add([by]);
  await made.getByRole('button', { name: 'Use passkey' }).click();
  await page
    .getByRole('dialog', { name: 'Passkey added' })
    .getByRole('button', { name: 'Done' })
    .click({ timeout: 60_000 });
  return added;
}

const marked = async (page: Page, r: Res): Promise<string> => {
  const word = uniq('w');
  await typeIn(page, await resourceFrame(page, r), `echo ${word}\r`, word);
  return word;
};

test.describe('the screens', () => {
  test.skip(!THERE.screens, WAITS.screens);

  test('turned on with a machine off: the others lock at once, that one once it is back and verified, and the browser works on', async ({
    seat,
  }) => {
    test.setTimeout(300_000);
    const me = await seat();
    const b = await machineId(me.page, 'b');
    await ask('stop b-engine');
    await expect
      .poll(async () => (await machines(me.page)).find((m) => m.machine_id === b)?.online, { timeout: 60_000 })
      .toBe(false);
    await turnOn(me, { pictured: true });
    await locks('a', 'on');
    await locks('c', 'on');
    for (const m of ['a', 'c'] as const) await expect(lockRow(me.page, m)).toContainText(LOCKED, { timeout: 60_000 });
    await expect(lockRow(me.page, 'b')).not.toContainText('Locked');
    await picture(me.page, 'settings-on-one-machine-silent', { tall: true });
    const touches = me.device.signed;
    await ask('start b-engine');
    // It gave no answer when Lock came on, so this browser has only the control plane's word for its
    // key: the person compares it at the machine before anything is locked with it.
    await rowSays(me.page, 'b', 'Not verified');
    await expect(lockRow(me.page, 'b').getByRole('button', { name: /^Lock( |$)/ })).toHaveCount(0);
    await verify(me.page, 'b', { wrong: 'a' });
    await expect(lockRow(me.page, 'b')).toContainText('Not locked', { timeout: 60_000 });
    expect(await lockOf('b')).toBe('off');
    await lockRow(me.page, 'b')
      .getByRole('button', { name: /^Lock( |$)/ })
      .click();
    await locks('b', 'on');
    await expect(lockRow(me.page, 'b')).toContainText(LOCKED, { timeout: 60_000 });
    await picture(me.page, 'settings-on', { tall: true });
    for (const m of ['a', 'b'] as const)
      await marked(me.page, await createTerminal(me.page, await machineId(me.page, m)));
    expect(me.device.signed, 'a touch for a terminal, after the one that turned Lock on').toBe(touches);

    // The machine locked late refuses a browser without the passkey, as the others do.
    const late = await createTerminal(me.page, b);
    const other = await seat();
    const atB = door('b');
    await openFromMachine(other.page, late);
    await atB.refused();
    atB.letNobodyIn();
  });

  test('turned on, off and on again within the limit of requests: a terminal created at once opens', async ({
    seat,
  }) => {
    test.setTimeout(300_000);
    const me = await seat();
    const refused: string[] = [];
    me.context.on('response', (r) => {
      if (r.status() === 429) refused.push(new URL(r.url()).pathname);
    });
    await turnOn(me);
    await openSettings(me.page);
    await lockSection(me.page).getByRole('button', { name: 'Turn off' }).click();
    await me.page
      .getByRole('dialog', { name: 'Turn off Lock?' })
      .getByRole('button', { name: 'Turn off Lock' })
      .click();
    for (const m of ['a', 'b', 'c'] as const) await locks(m, 'off');
    await me.page.getByRole('dialog').getByRole('button', { name: 'Done' }).click({ timeout: 60_000 });
    await me.device.drop();
    await turnOn(me);
    await open(me.page, await createTerminal(me.page, await machineId(me.page, 'a')));
    expect(refused, 'requests the control plane refused').toEqual([]);
  });

  test('a second browser signs in and is refused, unlocks with the synced passkey, and is in', async ({ seat }) => {
    test.setTimeout(300_000);
    const first = await seat();
    await turnOn(first);
    const t = await createTerminal(first.page, await machineId(first.page, 'a'));
    const word = await marked(first.page, t);

    const second = await seat();
    const a = door('a');
    await openFromMachine(second.page, t);
    await a.refused();
    a.letNobodyIn();
    await expect(tab(second.page, t)).not.toHaveAttribute('data-status', 'open');
    await expect(unlockCard(second.page)).toBeVisible();
    await picture(second.page, 'unlock-pane');

    await first.device.syncTo(second.device);
    // A touch the person thinks better of changes nothing, and can be made again.
    await second.device.refuse();
    await go(second.page, '/');
    await expect(unlockCard(second.page)).toBeVisible();
    await picture(second.page, 'unlock-home');
    await unlockFails(second.page);
    await picture(second.page, 'unlock-home-failed');
    a.letNobodyIn();
    await second.device.grant();
    await unlock(second);
    await open(second.page, t);
    await expect((await resourceFrame(second.page, t)).locator('.lem-test-rows')).toContainText(word, {
      timeout: 20_000,
    });
  });

  // The attack: whoever signs in to the account, with its password or its provider's help, and has
  // no passkey of the lock's: none at all, and then one of their own.
  test('a signed-in browser without the passkey gets no terminal, however it tries', async ({ seat }) => {
    test.setTimeout(300_000);
    const first = await seat();
    await turnOn(first);
    const id = await machineId(first.page, 'a');
    const t = await createTerminal(first.page, id);
    await first.page.goto('about:blank');

    const thief = await seat();
    const a = door('a');
    await openFromMachine(thief.page, t);
    await a.refused();
    await go(thief.page, '/');
    await unlockFails(thief.page);
    await thief.page.goto(`${D}/workspace`);
    await expect(tab(thief.page, t)).not.toHaveAttribute('data-status', 'open');
    const names = async () => {
      const r = await thief.page.request.get(`${D}/v1/machines/${id}/resources`, { headers: await asPage(thief.page) });
      return ((await r.json()) as { resources: { label: string }[] }).resources.map((x) => x.label);
    };
    const had = await names();
    await go(thief.page, `/machines/${id}`);
    await thief.page.getByRole('main').getByRole('button', { name: 'New terminal', exact: true }).click();
    const dialog = thief.page.getByRole('dialog', { name: 'New terminal' });
    await dialog.getByLabel('Name', { exact: true }).fill(uniq('thief'));
    const again = door('a');
    await dialog.getByRole('button', { name: 'Create terminal' }).click();
    await again.refused();
    expect(await names(), 'a terminal made without the passkey').toEqual(had);
    a.letNobodyIn();
    expect(await lockOf('a')).toBe('on');
  });

  test('signing out leaves nothing of the pass: signed in again, only the passkey opens a machine', async ({
    seat,
  }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    await showPane(me.page, t);
    const own = await ownTab(me, t);
    await live(own);
    expect(await passes(me.page), 'the pass is kept where this looks for it').toBe(1);

    await signOut(me.page);
    await expect(me.page.getByRole('link', { name: 'Sign in with Test IdP' })).toBeVisible({ timeout: 15_000 });
    // Either the tab's own leave ends too, or the person is told that it does not.
    const told = await me.page.getByText(/in their own tab can stay unlocked in this browser until/).isVisible();
    await expect.poll(() => passes(me.page), { message: 'passes kept after the sign-out' }).toBe(0);
    await signIn(me.page);
    expect(await passes(me.page), 'passes kept after the next sign-in').toBe(0);

    if (!told) {
      const a = door('a');
      await own.reload();
      await expect(unlockButton(own)).toBeVisible({ timeout: 45_000 });
      a.letNobodyIn();
    }
    await own.close();
    const a = door('a');
    const touches = me.device.signed;
    await openFromMachine(me.page, t);
    await expect(unlockCard(me.page)).toBeVisible({ timeout: 60_000 });
    await expect(tab(me.page, t)).not.toHaveAttribute('data-status', 'open');
    a.letNobodyIn();
    await unlock(me);
    await open(me.page, t);
    expect(me.device.signed, 'touches to be in again').toBeGreaterThan(touches);
  });

  test('turned off: the machines say so, and a browser with no passkey is in again', async ({ seat }) => {
    test.setTimeout(240_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    const word = await marked(me.page, t);
    await openSettings(me.page);
    await lockSection(me.page).getByRole('button', { name: 'Turn off' }).click();
    const dialog = me.page.getByRole('dialog', { name: 'Turn off Lock?' });
    await expect(dialog).toBeVisible();
    await picture(me.page, 'turn-off');
    await dialog.getByRole('button', { name: 'Turn off Lock' }).click();
    for (const m of ['a', 'b', 'c'] as const) await locks(m, 'off');
    const other = await seat();
    await open(other.page, t);
    await expect((await resourceFrame(other.page, t)).locator('.lem-test-rows')).toContainText(word, {
      timeout: 20_000,
    });
    expect(other.device.signed).toBe(0);
  });
});

/** The terminal in a browser tab of its own, from its pane's menu. */
async function ownTab({ context, page }: Seat, t: Res): Promise<Page> {
  const item = await paneMenuItem(page, t, 'Open in its own tab');
  await expect(item).toBeEnabled();
  const opened = context.waitForEvent('page');
  await item.click();
  return opened;
}

/** How many entries this browser keeps in one of Lock's stores. */
const kept = (page: Page, store: string): Promise<number> =>
  page.evaluate(
    (store) =>
      new Promise<number>((resolve, reject) => {
        const db = indexedDB.open('lem-lock');
        db.onerror = () => reject(db.error);
        db.onsuccess = () => {
          const n = db.result.transaction(store).objectStore(store).count();
          n.onerror = () => reject(n.error);
          n.onsuccess = () => {
            db.result.close();
            resolve(n.result);
          };
        };
      }),
    store,
  );
const passes = (page: Page) => kept(page, 'me');
const pending = (page: Page) => kept(page, 'pending');

async function live(p: Page): Promise<void> {
  await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
}

test.describe('a tab of its own', () => {
  test.skip(!THERE.tabs, WAITS.tabs);

  test('opened, reloaded, and opened cold in a browser that must unlock first', async ({ seat }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    await showPane(me.page, t);
    const touches = me.device.signed;
    const own = await ownTab(me, t);
    await live(own);
    await own.reload();
    await live(own);
    expect(me.device.signed, 'a touch for the tab, in a browser that had unlocked').toBe(touches);

    const address = `${(await originOf(me.page, t)).replace(/^https:\/\/[ar]/, 'https://t')}/`;
    const cold = await seat();
    await me.device.syncTo(cold.device);
    const a = door('a');
    const tabPage = await cold.context.newPage();
    await cold.device.ready(tabPage);
    await tabPage.goto(address);
    // Nobody pressed anything for it here, so it asks first.
    await tabPage
      .getByTestId('own-tab-confirm')
      .getByRole('button', { name: 'Open', exact: true })
      .click({ timeout: 45_000 });
    // It never met the lock: the machine turns the tab away, and going back leads to the passkey.
    await expect(tabPage.getByTestId('tab-lock-down')).toHaveText('This machine could not be opened.', {
      timeout: 45_000,
    });
    await a.refused();
    await tabPage.getByRole('button', { name: 'Open again' }).click();
    await expect(unlockButton(tabPage)).toBeVisible({ timeout: 45_000 });
    await picture(tabPage, 'unlock-tab');
    a.letNobodyIn();
    await unlockButton(tabPage).click();
    await live(tabPage);
    await expect.poll(() => cold.device.signed).toBe(1);
  });

  // The attack: the control plane makes the one-use code of every landing, so it can open the tab's
  // address with it before the dashboard does, and leave out or make up what the dashboard hands
  // over. A tab that went on would take whatever machine it is told is this one.
  test('a landing with the right code and no word of the dashboard connects to nothing', async ({ seat }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    const forgeries = {
      'nothing handed over': '',
      'a handover made up': `&d=${Buffer.alloc(400, 5).toString('base64url')}`,
      'a handover made up, with a number of its own': `&d=${Buffer.alloc(400, 5).toString('base64url')}&n=${Buffer.alloc(16, 6).toString('base64url')}`,
    };
    for (const [what, more] of Object.entries(forgeries)) {
      // The dashboard's answer is held, so that the forged landing is the first.
      let landing = '';
      let release = () => {};
      const held = new Promise<void>((done) => (release = done));
      await me.context.route(`${D}/v1/tabs`, async (route) => {
        const answer = await route.fetch();
        landing = ((await answer.json()) as { url: string }).url;
        await held;
        await route.fulfill({ response: answer }).catch(() => {});
      });
      await showPane(me.page, t);
      const item = await paneMenuItem(me.page, t, 'Open in its own tab');
      await expect(item).toBeEnabled();
      const opened = me.context.waitForEvent('page');
      await item.click();
      const real = await opened;
      await expect
        .poll(() => landing, { timeout: 30_000, message: 'the landing the control plane made' })
        .toContain('/__lem/tab/land#i=');

      const forged = await me.context.newPage();
      const asked: string[] = [];
      forged.on('request', (q) => {
        if (q.url().endsWith('/__lem/tab/connections')) asked.push(q.url());
      });
      await forged.goto(landing + more);
      await expect(
        forged.getByRole('button', { name: 'Open again' }),
        `${what}: the tab says it opened nothing`,
      ).toBeVisible({ timeout: 45_000 });
      expect(asked, `${what}: the tab asked for a connection`).toEqual([]);
      await expect(forged.getByTestId('tab-status')).toHaveCount(0);
      await forged.close();
      await real.close();
      release();
      await me.context.unroute(`${D}/v1/tabs`);
    }
  });
});

test.describe('a share', () => {
  test.skip(!THERE.shares, WAITS.shares);

  test('given under Lock, the guest watches with no passkey, until the owner stops sharing', async ({
    seat,
    owner: who,
  }) => {
    test.setTimeout(300_000);
    const owner = await seat();
    await turnOn(owner);
    const t = await createTerminal(owner.page, await machineId(owner.page, 'a'));
    const word = await marked(owner.page, t);
    await (await paneMenuItem(owner.page, t, 'Share…')).click();
    const dialog = owner.page.getByRole('dialog', { name: `Share "${t.label}"` });
    await dialog.getByRole('radio', { name: /Can view/ }).check({ force: true });
    await dialog.getByRole('textbox', { name: 'Email' }).fill('bob@lem.test');
    await dialog.getByRole('button', { name: 'Invite' }).click();
    const created = owner.page.getByRole('dialog', { name: 'Send this link to bob@lem.test' });
    const idp = owner.page.locator(`button[data-sub="${who}"]`);
    await expect(created.or(idp)).toBeVisible({ timeout: 30_000 });
    if (await idp.isVisible()) {
      await idp.click();
      await expect(dialog.getByTestId('share-resumed')).toBeVisible({ timeout: 30_000 });
      await dialog.getByRole('button', { name: 'Invite' }).click();
    }
    const link = await created.getByRole('textbox', { name: 'Invitation link' }).inputValue({ timeout: 30_000 });
    await owner.page.keyboard.press('Escape');

    const guest = await seat('bob');
    await guest.page.goto(link);
    await guest.page.getByRole('button', { name: 'Accept', exact: true }).click();
    // Under Lock an acceptance gives nothing yet: the owner's browser has to prove the share.
    await expect(guest.page.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(0, { timeout: 30_000 });
    await go(owner.page, '/');
    await (
      await openActivity(owner.page)
    )
      .getByRole('list', { name: 'Needs you' })
      .getByRole('listitem')
      .filter({ hasText: `Bob accepted your invitation to ${t.label}` })
      .getByRole('button', { name: 'Review' })
      .click({ timeout: 30_000 });
    const give = owner.page.getByRole('dialog', { name: 'Give access?' });
    await expect(give.getByTestId('guest-line')).toBeVisible();
    await picture(owner.page, 'give-access');
    await give.getByTestId('give-access').click();
    await expect(owner.page.getByTestId('access-given')).toBeVisible({ timeout: 30_000 });
    await picture(owner.page, 'access-given');
    await owner.page.getByRole('dialog', { name: 'Access given' }).getByRole('button', { name: 'Done' }).click();
    await go(guest.page, '/shared');
    await guest.page
      .getByRole('list', { name: 'Shared with you' })
      .getByRole('button', { name: `Open ${t.label}` })
      .click({ timeout: 30_000 });
    await expect(tab(guest.page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    await expect((await resourceFrame(guest.page, t)).locator('.lem-test-rows')).toContainText(word, {
      timeout: 20_000,
    });
    expect(guest.device.signed).toBe(0);

    const a = door('a');
    await showPane(owner.page, t);
    await (await paneMenuItem(owner.page, t, 'Stop sharing')).click();
    await expect(workspace(guest.page).getByTestId('view-end')).toHaveAttribute('data-reason', 'ended', {
      timeout: 20_000,
    });
    a.letNobodyIn();
  });
});

test.describe('the passkeys', () => {
  test.skip(!THERE.passkeys, WAITS.passkeys);

  test('a second one added and the first removed: the first no longer unlocks, the second does', async ({ seat }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    const [first] = await me.device.passkeys();
    if (first === undefined) throw new Error('no passkey');
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    const lost = await seat();
    await me.device.syncTo(lost.device);
    await unlockAnew(lost, t);
    await open(lost.page, t);

    const list = me.page.getByRole('list', { name: 'Passkeys', exact: true });
    const second = await addPasskey(me, first);
    await expect(list.getByRole('listitem')).toHaveCount(2);
    await picture(me.page, 'passkeys-two', { tall: true });
    await me.device.drop();
    await me.device.add([second]);
    // A machine that is off when the passkey goes still takes it, until it is back and has the news.
    await ask('stop b-engine');
    await list
      .getByRole('listitem')
      .first()
      .getByRole('button', { name: /^Remove / })
      .click();
    await expect(me.page.getByTestId('passkey-code')).toBeVisible();
    await picture(me.page, 'passkey-remove');
    await me.page.getByRole('alertdialog').getByRole('button', { name: 'Remove passkey' }).click();
    await me.page
      .getByRole('dialog', { name: 'Not removed everywhere yet' })
      .getByRole('button', { name: 'Done' })
      .click({ timeout: 60_000 });
    const stillOpens = list.getByRole('listitem').filter({ hasText: /still opens/i });
    await expect(stillOpens).toContainText(MACHINES.b, { timeout: 60_000 });
    await picture(me.page, 'passkeys-removal-pending', { tall: true });
    await ask('start b-engine');
    await expect
      .poll(
        async () => {
          await comeBack(me.page);
          return stillOpens.count();
        },
        { timeout: 90_000, intervals: [1_000], message: 'machines that have not taken the removal' },
      )
      .toBe(0);
    await picture(me.page, 'passkeys-removal-taken', { tall: true });

    await expect(tab(lost.page, t), "the lost device's session outlived its passkey").not.toHaveAttribute(
      'data-status',
      'open',
      { timeout: 30_000 },
    );
    const a = door('a');
    await go(lost.page, '/');
    await unlockFails(lost.page);
    a.letNobodyIn();

    const third = await seat();
    await third.device.add([second]);
    await unlockAnew(third, t);
    await open(third.page, t);
  });

  test('the other browsers signed out: their terminal and its own tab end, and they need the passkey again', async ({
    seat,
  }) => {
    test.setTimeout(400_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    // Its own pane would connect again at once, with its new pass, and be taken for somebody let in.
    await me.page.goto(`${D}/`);
    const other = await seat();
    await me.device.syncTo(other.device);
    await unlockAnew(other, t);
    await open(other.page, t);
    const own = await ownTab(other, t);
    await live(own);
    // Its unlocked dashboard is not needed for that: the tab opens again by itself.
    await own.reload();
    await live(own);

    const a = door('a');
    await openSettings(me.page);
    await me.page.getByRole('button', { name: 'Sign out other browsers', exact: true }).click();
    const ask = me.page.getByRole('alertdialog', { name: 'Sign out other browsers?' });
    await expect(ask).toBeVisible();
    await picture(me.page, 'sign-out-others');
    await ask.getByRole('button', { name: 'Sign out others' }).click();
    const over = me.page.getByRole('dialog', { name: 'Other browsers locked out' });
    await expect(over).toBeVisible({ timeout: 60_000 });
    await picture(me.page, 'others-signed-out');
    await over.getByRole('button', { name: 'Done' }).click();

    // The machine's refusal and the end of the sign-in race each other to it.
    await expect(own.getByText(/^(This machine could not be opened\.|Signed out of Lem)$/)).toBeVisible({
      timeout: 60_000,
    });
    await expect(own.locator('[data-testid="tab-status"][data-status="open"]')).toHaveCount(0);
    // Its terminal is in the other tab, so nothing in this one is connected and could tell it.
    await other.page.reload();
    await expect(other.page.getByRole('link', { name: 'Sign in with Test IdP' })).toBeVisible({ timeout: 60_000 });
    await signIn(other.page);
    await openFromMachine(other.page, t);
    await expect(unlockCard(other.page)).toBeVisible({ timeout: 60_000 });
    await expect(tab(other.page, t)).not.toHaveAttribute('data-status', 'open');
    // Nor does the sign-in alone bring the tab back: it has lost its own leave.
    await own.goto(`${(await originOf(other.page, t)).replace(/^https:\/\/[ar]/, 'https://t')}/`);
    await expect(unlockButton(own)).toBeVisible({ timeout: 45_000 });
    a.letNobodyIn();
    const touches = other.device.signed;
    await unlockButton(own).click();
    await live(own);
    await open(other.page, t);
    await expect.poll(() => other.device.signed - touches, { message: 'one touch for the tab and the pane' }).toBe(1);
  });
});

// What happens at the same time in two places. The passkey is a prompt that a person answers when they
// like, so each of these holds one open while the other place goes on.
test.describe('two at once', () => {
  test.skip(!THERE.passkeys, WAITS.passkeys);

  test('two tabs of one browser turn Lock on: one lock, on every machine and in both tabs', async ({ seat }) => {
    test.setTimeout(400_000);
    const me = await seat();
    const page = await me.context.newPage();
    await me.device.ready(page);
    await page.goto(`${D}/`);
    await allOnline(page);
    const tabs = [me.page, page];

    const touches = [];
    for (const p of tabs) {
      await openSettings(p);
      await lockSection(p).getByRole('button', { name: 'Turn on Lock' }).click();
      await expect(p.getByRole('region', { name: 'Machines to lock' })).toBeVisible({ timeout: 60_000 });
      await p.getByRole('dialog', { name: 'Turn on Lock' }).getByRole('button', { name: 'Create passkey' }).click();
      await expect(p.getByRole('dialog', { name: 'Passkey created' })).toBeVisible({ timeout: 30_000 });
      touches.push(await holdTouch(p));
    }
    for (const [i, p] of tabs.entries()) {
      await p.getByRole('button', { name: 'Use passkey' }).click();
      await touches[i]?.asked();
    }
    await Promise.all(touches.map((t) => t.give()));

    for (const m of ['a', 'b', 'c'] as const) await locks(m, 'on');
    // Not the words of the dialog that lost: what both tabs show in the end, also when loaded again.
    for (const p of tabs) {
      await p.reload();
      await openSettings(p);
      for (const m of ['a', 'b', 'c'] as const) await expect(lockRow(p, m)).toContainText(LOCKED, { timeout: 60_000 });
    }
    const ids = await Promise.all((['a', 'b', 'c'] as const).map(lockId));
    expect(ids[0]).not.toBe('');
    expect(new Set(ids), 'the lock of each machine').toHaveProperty('size', 1);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    // With Lock or without, a tab learns of a terminal made in another only once a person comes back to it
    // or loads it again, and in this test nobody ever leaves either.
    await page.reload();
    await openFromMachine(page, t);
    await open(page, t);
  });

  for (const where of ['another browser', 'another tab'] as const)
    test(`a passkey is added here while ${where} removes one: lost, nothing kept, and the next change goes through`, async ({
      seat,
    }) => {
      test.setTimeout(500_000);
      const me = await seat();
      await turnOn(me);
      const [first] = await me.device.passkeys();
      if (first === undefined) throw new Error('no passkey');
      const list = (p: Page) => p.getByRole('list', { name: 'Passkeys', exact: true }).getByRole('listitem');
      const second = await addPasskey(me, first);
      await expect(list(me.page)).toHaveCount(2);

      const t = await createTerminal(me.page, await machineId(me.page, 'a'));
      let other = me;
      if (where === 'another browser') {
        other = await seat();
        await other.device.add([second]);
        await unlockAnew(other, t);
      } else {
        other = { ...me, page: await me.context.newPage() };
        await me.device.ready(other.page);
        await other.page.goto(`${D}/`);
        await allOnline(other.page);
      }

      // Here a third is made, and the touch that would add it is awaited.
      await openSettings(me.page);
      await me.page.getByRole('button', { name: 'Add passkey', exact: true }).click();
      await me.device.drop();
      await createPasskey(me.page);
      const made = me.page.getByRole('dialog', { name: 'Passkey made' });
      await expect(made).toBeVisible({ timeout: 30_000 });
      await expect.poll(async () => (await me.device.passkeys()).length).toBe(1);
      await me.device.drop();
      await me.device.add([second]);
      const touch = await holdTouch(me.page);
      await made.getByRole('button', { name: 'Use passkey' }).click();
      await touch.asked();

      // There the first is removed meanwhile, and every machine has taken that.
      await openSettings(other.page);
      await list(other.page)
        .first()
        .getByRole('button', { name: /^Remove / })
        .click();
      await other.page.getByRole('alertdialog').getByRole('button', { name: 'Remove passkey' }).click();
      await other.page.getByRole('dialog').getByRole('button', { name: 'Done' }).click({ timeout: 60_000 });
      await expect(list(other.page)).toHaveCount(1, { timeout: 60_000 });
      const heads = () => Promise.all((['a', 'b', 'c'] as const).map(head));
      const before = await heads();
      expect(new Set(before), 'the state of each machine').toHaveProperty('size', 1);

      await touch.give();
      await expect(me.page.getByRole('dialog').getByText(/changed your passkeys first/)).toBeVisible({
        timeout: 60_000,
      });
      expect(await pending(me.page), 'a Change kept to be sent').toBe(0);
      await me.page.reload();
      await openSettings(me.page);
      await expect(list(me.page)).toHaveCount(1, { timeout: 60_000 });
      expect(await heads(), 'a machine took the lost Change').toEqual(before);

      // And this browser is not stuck: its next change is made and taken.
      await addPasskey(me, second);
      await expect(list(me.page)).toHaveCount(2);
      expect(await heads()).not.toEqual(before);
    });

  test('a page closed before it hears that its change was taken: the next one is not stuck', async ({ seat }) => {
    test.setTimeout(400_000);
    const me = await seat();
    await turnOn(me);
    const [first] = await me.device.passkeys();
    if (first === undefined) throw new Error('no passkey');
    const names = ['a', 'b', 'c'] as const;
    const before = await head('a');

    // The page goes deaf as it hands over what it signed: the machines take it, and it never learns of it.
    // Not before that, for it asks them once more after the press, and signs nothing unless they answer.
    const page = await me.context.newPage();
    await me.device.ready(page);
    let deaf = false;
    await page.routeWebSocket(/\/v1\/signaling(\?user=[^&]*)?$/, (ws) => {
      const server = ws.connectToServer();
      server.onMessage((m) => {
        if (!deaf) ws.send(m);
      });
    });
    await page.route('**/v1/locks', async (route) => {
      deaf ||= (await pending(page)) > 0;
      await route.continue();
    });
    await page.goto(`${D}/`);
    await allOnline(page);
    await me.page.close();
    await openSettings(page);
    await page.getByRole('button', { name: 'Add passkey', exact: true }).click();
    await me.device.drop();
    await createPasskey(page);
    const made = page.getByRole('dialog', { name: 'Passkey made' });
    await expect(made).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await me.device.passkeys()).length).toBe(1);
    await me.device.drop();
    await me.device.add([first]);
    await made.getByRole('button', { name: 'Use passkey' }).click();
    for (const m of names)
      await expect.poll(() => head(m), { timeout: 60_000, message: `the state of machine ${m}` }).not.toBe(before);
    expect(await pending(page), 'the page knows already that it was taken').toBe(1);
    await page.close();

    const next = { ...me, page: await me.context.newPage() };
    await me.device.ready(next.page);
    await next.page.goto(`${D}/`);
    await allOnline(next.page);
    await openSettings(next.page);
    const list = next.page.getByRole('list', { name: 'Passkeys', exact: true }).getByRole('listitem');
    await expect(list).toHaveCount(2, { timeout: 60_000 });
    await expect.poll(() => pending(next.page), { timeout: 60_000, message: 'Changes still to be sent' }).toBe(0);
    await addPasskey(next, first);
    await expect(list).toHaveCount(3);
    for (const m of names) await locks(m, 'on');
  });
});

test.describe('a machine this browser has no reason to believe', () => {
  test.skip(!THERE.passkeys, WAITS.passkeys);

  test('it is verified with the code lem lock status prints there, and only then locked', async ({ seat }) => {
    test.setTimeout(300_000);
    const first = await seat();
    const b = await machineId(first.page, 'b');
    await ask('stop b-engine');
    await expect
      .poll(async () => (await machines(first.page)).find((m) => m.machine_id === b)?.online, { timeout: 60_000 })
      .toBe(false);
    await turnOn(first);
    const t = await createTerminal(first.page, await machineId(first.page, 'a'));
    const second = await seat();
    await first.device.syncTo(second.device);
    await unlockAnew(second, t);
    await ask('start b-engine');
    await allOnline(second.page);

    await openSettings(second.page);
    const row = lockRow(second.page, 'b');
    await rowSays(second.page, 'b', 'Not verified');
    await expect(row.getByRole('button', { name: /^Lock( |$)/ })).toHaveCount(0);
    await verify(second.page, 'b', { wrong: 'a' });
    await row.getByRole('button', { name: /^Lock( |$)/ }).click();
    await locks('b', 'on');
  });

  test('Lock is turned off while it is not verified: it is named as not checked, and opens as without Lock', async ({
    seat,
  }) => {
    test.setTimeout(400_000);
    const me = await seat();
    const b = await machineId(me.page, 'b');
    await ask('stop b-engine');
    await expect
      .poll(async () => (await machines(me.page)).find((m) => m.machine_id === b)?.online, { timeout: 60_000 })
      .toBe(false);
    await turnOn(me);
    await ask('start b-engine');
    await allOnline(me.page);
    await openSettings(me.page);
    await rowSays(me.page, 'b', 'Not verified');

    await lockSection(me.page).getByRole('button', { name: 'Turn off' }).click();
    await me.page
      .getByRole('dialog', { name: 'Turn off Lock?' })
      .getByRole('button', { name: 'Turn off Lock' })
      .click();
    for (const m of ['a', 'c'] as const) await locks(m, 'off');
    const over = me.page.getByRole('dialog');
    await expect(over.getByRole('button', { name: 'Done' })).toBeVisible({ timeout: 60_000 });
    // a and c have said that it is off. b says so too, under a key that nobody vouches for.
    await expect(over).not.toContainText(MACHINES.a, { timeout: 60_000 });
    await expect(over).not.toContainText(MACHINES.c);
    await expect(over).toContainText(MACHINES.b);
    await expect(over).toContainText(/not checked/i);
    await expect(over).not.toContainText('delete its passkeys');
    await picture(me.page, 'turned-off-one-not-checked');
    await over.getByRole('button', { name: 'Done' }).click();

    const touches = me.device.signed;
    const t = await createTerminal(me.page, b);
    await marked(me.page, t);
    expect(me.device.signed, 'a touch without Lock').toBe(touches);
  });
});

test.describe('every passkey lost', () => {
  test.skip(!THERE.lost, WAITS.lost);

  test('lem unlock opens the machine it is run on and no other; with every machine unlocked, Lock is turned on anew', async ({
    seat,
  }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    const [old] = await me.device.passkeys();
    await me.device.drop();

    const next = await seat();
    const a = door('a');
    await openFromMachine(next.page, t);
    await a.refused();
    a.letNobodyIn();
    await go(next.page, '/');
    // The way back is offered only once a try has failed.
    const wayBack = unlockCard(next.page).getByRole('button', { name: 'I lost my passkeys' });
    await expect(unlockButton(next.page)).toBeVisible();
    await expect(wayBack).toHaveCount(0);
    await unlockFails(next.page);
    await wayBack.click();
    await expect(next.page.getByTestId('all-lost')).toContainText('lem unlock');
    await picture(next.page, 'all-lost');

    expect((await unlockAt('a')).code).toBe(0);
    expect(await lockOf('a')).toBe('off');
    // This browser never met the lock, so whatever a machine tells it now is under a key that nobody
    // vouches for: it must not call one unlocked, or locked, on that.
    await expect(next.page.getByRole('list', { name: 'Your machines', exact: true })).toHaveCount(0);
    await open(next.page, t);
    expect(await lockOf('b')).toBe('on');
    expect(await lockOf('c')).toBe('on');
    for (const m of ['b', 'c'] as const) expect((await unlockAt(m)).code).toBe(0);

    await turnOn(next);
    for (const m of ['a', 'b', 'c'] as const) await locks(m, 'on');
    expect((await next.device.passkeys())[0]?.credentialId, 'a new passkey').not.toBe(old?.credentialId);
  });
});
