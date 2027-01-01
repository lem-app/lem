// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Lock as a person meets it: the real control plane, engines and passkey prompts, nothing faked
// between them. What the machines hold is asked of the machines (lem lock status, the engine's log),
// not of the screen. The control plane here is the honest one: but for the landing forged below, what
// a lying one could do is for the unit tests and the engine's.

import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { test as base, expect } from '../lib/fixtures.ts';
import {
  D,
  allOnline,
  ask,
  asPage,
  choosePane,
  createTerminal,
  go,
  listRequests,
  listsRead,
  log,
  machineId,
  machines,
  open,
  openActivity,
  openButton,
  openFromMachine,
  openSettings,
  settingsList,
  originOf,
  paneHead,
  paneMenuItem,
  pressNewTerminal,
  resourceFrame,
  showPane,
  signIn,
  signOut,
  startAgent,
  tab,
  typeIn,
  uniq,
  unnamed,
  workspace,
  LOGS,
  MACHINES,
  type ListAsk,
  type MachineName,
  type Person,
  type Res,
} from '../lib/lem.ts';
import { addMachine, addMachines, damageLock, lockOf, lockStatus, lockOffAt, runLine } from '../lib/lock.ts';
import { Device, holdTouch, ignoreNames, keepSilent, presses, type Credential } from '../lib/passkeys.ts';
import { picture } from '../lib/pictures.ts';
import { hookContext } from '../lib/term-hook.ts';

/** What the journey's own account asked of its machines, in all its browsers. */
interface Asked {
  browsers: number;
  at: number[];
  refused: string[];
}

type ControlPlane = 'proto16' | 'lies' | 'shipped';

interface Seat {
  context: BrowserContext;
  page: Page;
  device: Device;
}

// How many accounts are taken. In a file: after a test that failed, Playwright goes on in a new process.
const TAKEN = join(tmpdir(), 'lem-lock-owners');

// The control plane lets one address add ten machines an hour, counts them in memory, and a machine is added
// once for each account, or twice where a journey removes it.
const ACCOUNTS_BETWEEN_RESTARTS = 6;

const test = base.extend<{ added: MachineName[]; owner: Person; controlIs: (which: ControlPlane) => Promise<void>; seat: (who?: Person, device?: { synced: boolean }) => Promise<Seat>; asked: Asked }>({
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
  added: [['a', 'b', 'c'], { option: true }],
  // The account each journey has to itself, with these machines added to it anew.
  owner: async ({ browser, added }: { browser: Browser; added: MachineName[] }, use) => {
    appendFileSync(TAKEN, '.');
    const taken = readFileSync(TAKEN, 'utf8').length;
    const who: Person = `owner-${taken}`;
    const context = await browser.newContext();
    if (taken % ACCOUNTS_BETWEEN_RESTARTS === 0) {
      await ask('restart control');
      await expect
        .poll(async () => (await context.request.get(`${D}/v1/me`).catch(() => null))?.status(), {
          timeout: 60_000,
          message: 'the control plane listens again',
        })
        .toBe(401);
    }
    await ask('reenrol all', 180_000);
    const page = await context.newPage();
    await signIn(page, who);
    await addMachines(page, added);
    await context.close();
    await use(who);
  },
  // Another control plane than the one that ships, until the test has ended or puts that one back: proto16 is from
  // before machines reached each other, and lies says that every machine is in its owner's network.
  controlIs: async ({ owner: _ }, use) => {
    const is = (which: ControlPlane) => ask(`control-is ${which}`);
    try {
      await use(is);
    } finally {
      await ask('control-is shipped');
    }
  },
  // A browser of its own, signed in, on a device with no passkey yet.
  seat: async ({ browser, owner, asked }, use) => {
    const made: BrowserContext[] = [];
    await use(async (who = owner, kind) => {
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
      const device = await Device.of(context, kind);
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

// Its heading says on how many machines it is on.
const lockSection = (page: Page): Locator => page.getByRole('region', { name: /^Lock($| is on$|ed on )/ });

/** pictured: takes the pictures of the way there too. */
async function turnOn(seat: Seat, { pictured = false, name = '' } = {}): Promise<void> {
  const { page } = seat;
  const shoot = (state: string, tall = false) => (pictured ? picture(page, state, { tall }) : undefined);
  await openSettings(page, 'Lock');
  await expect(lockSection(page).getByRole('button', { name: 'Turn on Lock' })).toBeVisible();
  await shoot('settings-off', true);
  await lockSection(page).getByRole('button', { name: 'Turn on Lock' }).click();
  await finishTurningOn(seat, { shoot, name });
}

async function finishTurningOn(
  { page, device }: Seat,
  { shoot = () => undefined, name = '' }: { shoot?: (state: string, tall?: boolean) => Promise<void> | undefined; name?: string } = {},
): Promise<void> {
  await expect(page.getByRole('dialog', { name: 'Turn on Lock' }).getByRole('list', { name: 'Machines' })).toBeVisible({
    timeout: 60_000,
  });
  await shoot('turn-on-machines');
  // Two presses, a touch each: the passkey is made, then used once. Nothing is locked before that.
  await page.getByRole('dialog', { name: 'Turn on Lock' }).getByRole('button', { name: 'Create passkey' }).click();
  const created = page.getByRole('dialog', { name: 'Passkey created' });
  await expect(created).toBeVisible({ timeout: 30_000 });
  await shoot('turn-on-second-touch');
  if (name !== '') await created.getByLabel('Name', { exact: true }).fill(name);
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
const unlockButton = (page: Page): Locator =>
  unlockCard(page).getByRole('button', { name: 'Use passkey', exact: true });

/** A press that does not unlock: the card says so and stays. */
async function unlockFails(page: Page): Promise<void> {
  await unlockButton(page).click();
  await expect(unlockCard(page).getByRole('alert')).toBeVisible({ timeout: 30_000 });
}

async function unlock({ page }: Seat): Promise<void> {
  await go(page, '/');
  const asked = await presses(page);
  await unlockButton(page).click();
  await expect(unlockButton(page)).toHaveCount(0, { timeout: 30_000 });
  expect(await asked(), 'one touch for every machine').toHaveLength(1);
}

/**
 * Unlocks a browser that never met the lock. It hears of it from the first machine it opens, and shows
 * a Home like any other until then: every journey that takes this for granted does so here.
 */
async function unlockAnew(seat: Seat, t: Res): Promise<void> {
  await openFromMachine(seat.page, unnamed(t));
  await expect(unlockCard(seat.page)).toBeVisible({ timeout: 60_000 });
  await unlock(seat);
}

const codeOf = async (m: MachineName) => /^ {2}machine key: +(\S+)$/m.exec((await lockStatus(m)).text)?.[1] ?? '';

/** Compares machine m's code: another machine's is refused, its own is taken. */
async function verify(page: Page, m: MachineName, { wrong }: { wrong: MachineName }): Promise<void> {
  const code = await codeOf(m);
  expect(code).not.toBe('');
  // Beside a key that changed, in the menu of any other.
  const beside = lockRow(page, m).getByRole('button', { name: /^Verify / });
  if (await beside.isVisible()) await beside.click();
  else {
    await lockRow(page, m)
      .getByRole('button', { name: /^More: / })
      .click();
    await page.getByRole('menuitem', { name: 'Verify', exact: true }).click();
  }
  const dialog = page.getByRole('dialog', { name: /^Verify/ });
  await expect(dialog).toContainText('lem lock status');
  await picture(page, 'verify');
  expect(await dialog.innerText(), 'the page shows the code it expects').not.toContain(code);
  await dialog.getByLabel('Machine key', { exact: true }).fill(await codeOf(wrong));
  await dialog.getByRole('button', { name: 'Verify' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible({ timeout: 30_000 });
  await dialog.getByLabel('Machine key', { exact: true }).fill(code);
  await dialog.getByRole('button', { name: 'Verify' }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

/** What machine m's engine has let in or refused from now on, but for the lists `except` of another page. */
function door(m: MachineName, except: readonly ListAsk[] = []) {
  const from = log(`${m}-engine.log`).length;
  const since = () => log(`${m}-engine.log`).slice(from);
  return {
    refused: () =>
      expect
        .poll(since, { timeout: 60_000, message: `machine ${m} refused the browser` })
        .toMatch(/answer refused: lock: |secret request \S+: refused: lock: |operation \S+: refused: lock: /),
    letNobodyIn: () => {
      const others = since()
        .split('\n')
        .filter((l) => !except.some(({ cid }) => cid !== undefined && l.includes(` admission: connection ${cid} `)));
      expect(others.join('\n'), `machine ${m} let a browser in`).not.toMatch(/admission: .*: admitted$/m);
    },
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
async function addPasskey({ page, device }: Seat, by: Credential, name = ''): Promise<Credential> {
  await openSettings(page, 'Lock');
  await page.getByRole('button', { name: 'Add passkey', exact: true }).click();
  // One that holds a passkey of the lock makes no other.
  await device.drop();
  await createPasskey(page);
  const made = page.getByRole('dialog', { name: 'Passkey created' });
  await expect(made).toBeVisible({ timeout: 30_000 });
  await picture(page, 'passkey-made');
  if (name !== '') await made.getByLabel('Name', { exact: true }).fill(name);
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

const passkeyRows = (page: Page): Locator =>
  page.getByRole('list', { name: 'Passkeys', exact: true }).getByRole('listitem');

/** Gives the passkey in this row another name, with one touch, and waits until a machine has it. */
async function renamePasskey({ page }: Seat, row: Locator, name: string): Promise<void> {
  const asked = await presses(page);
  await row.getByRole('button', { name: /^Rename / }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename passkey' });
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await picture(page, 'passkey-rename');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden({ timeout: 60_000 });
  await expect(passkeyRows(page).filter({ hasText: name })).toContainText('added', { timeout: 60_000 });
  expect(await asked(), 'touches for a rename').toHaveLength(1);
}

/** What the engine says at the machine, once it says it. */
const statusSays = (m: MachineName, what: RegExp) =>
  expect.poll(async () => (await lockStatus(m)).text, { timeout: 60_000, message: `lem lock status on ${m}` }).toMatch(what);

/** Everything the page sends the control plane and gets from it, but for its own files. */
function overheard(context: BrowserContext): string[] {
  const all: string[] = [];
  context.on('request', (q) => {
    if (q.url().includes('/v1/')) all.push(`${q.url()} ${q.postData() ?? ''}`);
  });
  context.on('response', async (r) => {
    if (r.url().includes('/v1/')) all.push(await r.text().catch(() => ''));
  });
  context.on('page', (p) =>
    p.on('websocket', (ws) => {
      ws.on('framesent', ({ payload }) => all.push(payload.toString()));
      ws.on('framereceived', ({ payload }) => all.push(payload.toString()));
    }),
  );
  return all;
}

/** Starts machine m's engine anew, as this checkout's with other control versions, or as it is. */
async function startAs(m: MachineName, version: 12 | 15 | 16 | null): Promise<void> {
  for (const v of [12, 15, 16]) rmSync(`${LOGS}/${m}-engine-proto${v}`, { force: true });
  const at = log(`${m}-engine.log`).length;
  if (version !== null) writeFileSync(`${LOGS}/${m}-engine-proto${version}`, '');
  // Only a and b can be restarted in one.
  await ask(`stop ${m}-engine`);
  await ask(`start ${m}-engine`);
  const name = version === null ? "lem (this checkout's engine)" : `lem-proto${version}`;
  await expect.poll(() => log(`${m}-engine.log`).slice(at), { timeout: 60_000 }).toContain(name);
}

/** While body runs, machine b's engine is this checkout's without the later control versions: 12 is from before
 * names, 15 from before the control plane's copy. */
async function olderEngineB(version: 12 | 15, body: () => Promise<void>): Promise<void> {
  try {
    await startAs('b', version);
    await body();
  } finally {
    await startAs('b', null);
  }
}

/** Removes machine m, and adds it anew from the same page. */
async function addAgain(page: Page, m: 'b', who: Person): Promise<void> {
  await go(page, `/machines/${await machineId(page, m)}`);
  await page.getByRole('button', { name: 'Remove machine' }).click();
  const remove = page
    .getByRole('alertdialog', { name: `Remove ${MACHINES[m]}?` })
    .getByRole('button', { name: 'Remove' });
  await remove.click();
  // This control plane calls a sign-in recent for a minute, and this one is older or about to be.
  await page.waitForURL((u) => u.href === `${D}/machines` || u.origin !== D);
  if (new URL(page.url()).origin !== D) {
    await page.locator(`button[data-sub="${who}"]`).click();
    await remove.click();
  }
  await expect(page).toHaveURL(`${D}/machines`);
  await ask(`reenrol ${m}-engine`);
  await addMachine(page, m, who);
  await allOnline(page);
  await locks(m, 'on');
}

const networkCard = (page: Page): Locator => page.getByRole('list', { name: 'In your network' });

/** Switches these machines in the network's list, with one touch for all. */
async function switchInNetwork({ page }: Seat, ...ms: MachineName[]): Promise<void> {
  await openSettings(page, 'Lock');
  for (const m of ms) await networkCard(page).getByRole('switch', { name: MACHINES[m] }).click({ timeout: 60_000 });
  const use = page.getByRole('button', { name: 'Use passkey', exact: true });
  await use.click();
  await expect(use).toHaveCount(0, { timeout: 60_000 });
  await expect(networkCard(page).getByText('Waiting for a change')).toHaveCount(0, { timeout: 60_000 });
}

/** A terminal at machine m: types a line there, and waits for what it says. */
async function shellAt(page: Page, m: MachineName) {
  const r = await createTerminal(page, await machineId(page, m));
  const back = async () => {
    await go(page, '/workspace');
    await showPane(page, r);
    return resourceFrame(page, r);
  };
  return {
    runs: async (line: string, says: string) => typeIn(page, await back(), `${line}\r`, says),
    says: async (what: string) =>
      expect((await back()).locator('.lem-test-rows')).toContainText(what, { timeout: 90_000 }),
  };
}

/** Gives the service open in its dialog to all machines. This control plane calls a sign-in recent for a minute. */
async function giveToAll(page: Page, service: string, who: Person): Promise<void> {
  const dialog = page.getByRole('dialog', { name: service });
  const give = dialog.getByRole('button', { name: 'Give access' });
  await dialog.getByRole('switch', { name: 'All machines' }).click();
  await give.click();
  const again = page.locator(`button[data-sub="${who}"]`);
  const given = page.getByRole('list', { name: 'Services' }).getByText('All machines');
  await expect(given.or(again)).toBeVisible({ timeout: 60_000 });
  if (await again.isVisible()) {
    await again.click();
    await give.click({ timeout: 60_000 });
  }
  await expect(given).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
}

const MUCH = 3_000_000;

interface State {
  schema: number;
  links?: { host: object }[];
}

/** What machine m keeps of its services and its access. */
async function stateOf(m: MachineName): Promise<State> {
  await ask(`read-state ${m}`);
  return JSON.parse(readFileSync(`${LOGS}/${m}-state.json`, 'utf8')) as State;
}

/**
 * Gives machine m the access that had holds, by its state file, and takes its lock away. The access is held to the key
 * of the machine it goes to, so m's own engine does not ask whether either is in the network.
 */
async function takesOver({ page }: Seat, m: MachineName, had: State, to: MachineName): Promise<void> {
  const own = await stateOf(m);
  const id = await machineId(page, to);
  const res = await page.request.get(`${D}/v1/machines?keys=1`, { headers: await asPage(page) });
  const { machines: all } = (await res.json()) as { machines: { machine_id: string; key_version: number; key: object }[] };
  const host = all.find((x) => x.machine_id === id);
  if (host === undefined || had.links?.length !== 1) throw new Error(`no ${to}, or no access to it`);
  const links = had.links.map((l) => ({ ...l, host: { machine: id, key_version: host.key_version, ...host.key } }));
  const file = `${LOGS}/${m}-state.json`;
  rmSync(file);
  writeFileSync(file, JSON.stringify({ ...own, schema: had.schema, links }), { mode: 0o644 });
  await ask(`write-state ${m}`);
  await ask(`stop ${m}-engine`);
  await ask(`start ${m}-engine`);
  await allOnline(page);
}

// perl, as the machines have no other program that listens: it says back what it is told, to each that connects.
const ECHO = (port: number) =>
  `perl -MIO::Socket::INET -e '$s=IO::Socket::INET->new(Listen=>9,LocalAddr=>"127.0.0.1",LocalPort=>${port}) or die;` +
  `print "ser","ves\\n";$SIG{CHLD}="IGNORE";while($c=$s->accept){if(!fork){while(sysread $c,$b,65536){print $c $b;$c->flush}exit}close $c}' &`;

/** Turns Lock on, puts a and b in the network, and gives a service of a's to all machines. */
async function echoForAll(me: Seat, who: Person, port: number): Promise<void> {
  const { page } = me;
  await turnOn(me);
  await switchInNetwork(me, 'a', 'b');
  await picture(page, 'network', { tall: true });
  const atA = await shellAt(page, 'a');
  await atA.runs(ECHO(port), 'serves');
  await go(page, `/machines/${await machineId(page, 'a')}`);
  await page.getByRole('button', { name: 'Add service' }).click();
  const add = page.getByRole('dialog', { name: 'Add service' });
  await add.getByLabel('Port').fill(`${port}`);
  await add.getByLabel('Name').fill('echo');
  await add.getByRole('button', { name: 'Add service' }).click();
  await page.getByRole('button', { name: 'Access: echo' }).click();
  await picture(page, 'service-access');
  await giveToAll(page, 'echo', who);
  await picture(page, 'services', { tall: true });
}

const marked = async (page: Page, r: Res): Promise<string> => {
  const word = uniq('w');
  await typeIn(page, await resourceFrame(page, r), `echo ${word}\r`, word);
  return word;
};

test.describe('the screens', () => {
  test('turned on with a machine off: the others lock at once, that one with one press once it is back, and the browser works on', async ({
    owner,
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
    for (const m of ['a', 'c'] as const) await expect(lockRow(me.page, m)).toContainText('Locked', { timeout: 60_000 });
    await expect(lockRow(me.page, 'b')).toContainText('Offline');
    await picture(me.page, 'settings-on-one-machine-offline', { tall: true });
    const size = me.page.viewportSize();
    if (size === null) throw new Error('a page without a size');
    await me.page.setViewportSize({ width: 390, height: 844 });
    await go(me.page, '/settings');
    await expect(settingsList(me.page).getByRole('link', { name: 'Lock' })).toHaveText('Lock2 of 3 machines');
    await picture(me.page, 'settings-list-one-machine-offline');
    await go(me.page, '/settings/lock');
    await me.page.setViewportSize(size);
    const touches = me.device.signed;
    await ask('start b-engine');
    // Nobody comes back to this page or loads it again: it learns by itself that the machine is there.
    await expect(lockRow(me.page, 'b')).toContainText('Not locked', { timeout: 90_000 });
    expect(await lockOf('b')).toBe('off');
    await lockRow(me.page, 'b')
      .getByRole('button', { name: /^Lock( |$)/ })
      .click();
    await locks('b', 'on');
    await expect(lockRow(me.page, 'b')).toContainText('Locked', { timeout: 60_000 });
    await picture(me.page, 'settings-on', { tall: true });
    for (const m of ['a', 'b'] as const)
      await marked(me.page, await createTerminal(me.page, await machineId(me.page, m)));
    expect(me.device.signed, 'a touch for a terminal, after the one that turned Lock on').toBe(touches);

    // The machine locked late refuses a browser without the passkey, as the others do.
    const late = await createTerminal(me.page, b);
    const other = await seat();
    const atB = door('b');
    await openFromMachine(other.page, unnamed(late));
    await atB.refused();
    atB.letNobodyIn();

    await damageLock('b');
    await openSettings(me.page, 'Lock');
    await expect(lockRow(me.page, 'b')).toContainText('Cannot use your lock.', { timeout: 90_000 });
    await picture(me.page, 'settings-stuck', { tall: true });
    await addAgain(me.page, 'b', owner);

    // The last day of the pass, by this browser's clock alone.
    const later = Date.now() + 29.5 * 24 * 60 * 60 * 1000;
    await me.page.clock.install({ time: later });
    await me.page.reload();
    await me.device.refuse();
    const row = me.page.getByTestId('pass-ending');
    for (const page of ['/', '/workspace'] as const) {
      await go(me.page, page);
      await expect(row).toBeVisible({ timeout: 30_000 });
      await picture(me.page, page === '/' ? 'ending-home' : 'ending-workspace');
    }
    await workspace(me.page).getByTestId('pane-name').click();
    await me.page.getByRole('menuitem', { name: 'Full screen' }).click();
    await expect(row).toBeVisible();
    // Chromium resizes no window that is full screen, and the pictures below are of several widths.
    await me.page.getByTestId('exit-full').click();
    await row.getByRole('button', { name: 'Use passkey' }).click();
    const failed = me.page.getByRole('dialog', { name: 'Unlock your machines' });
    await expect(failed.getByRole('alert')).toHaveText('No passkey was used.', { timeout: 30_000 });
    await picture(me.page, 'ending-failed');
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
    await openSettings(me.page, 'Lock');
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
    await openFromMachine(second.page, unnamed(t));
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
    await openFromMachine(thief.page, unnamed(t));
    await expect(unlockCard(thief.page)).toBeVisible({ timeout: 60_000 });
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
    const dialog = await pressNewTerminal(thief.page);
    await dialog.getByLabel('Name', { exact: true }).fill(uniq('thief'));
    const again = door('a');
    await dialog.getByRole('button', { name: 'Create terminal' }).click();
    await again.refused();
    expect(await names(), 'a terminal made without the passkey').toEqual(had);
    a.letNobodyIn();
    expect(await lockOf('a')).toBe('on');
  });

  test('signing out leaves nothing of the pass: signed in again, only the passkey opens a machine', async ({
    owner,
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
    await signIn(me.page, owner);
    expect(await passes(me.page), 'passes kept after the next sign-in').toBe(0);

    if (told) {
      console.log('its own tab: the person was told that it can stay unlocked, so it is not opened again');
    } else {
      const a = door('a');
      await own.reload();
      await expect(unlockButton(own)).toBeVisible({ timeout: 45_000 });
      a.letNobodyIn();
    }
    await own.close();
    const a = door('a');
    const touches = me.device.signed;
    await openFromMachine(me.page, unnamed(t));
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
    await openSettings(me.page, 'Lock');
    await lockSection(me.page).getByRole('button', { name: 'Turn off' }).click();
    const dialog = me.page.getByRole('dialog', { name: 'Turn off Lock?' });
    await expect(dialog).toBeVisible();
    await picture(me.page, 'turn-off');
    await ask('stop b-engine');
    await dialog.getByRole('button', { name: 'Turn off Lock' }).click();
    for (const m of ['a', 'c'] as const) await locks(m, 'off');
    await me.page.getByRole('dialog').getByRole('button', { name: 'Done' }).click({ timeout: 60_000 });
    await expect(lockRow(me.page, 'b')).toContainText('Locked until it is back online', { timeout: 60_000 });
    await expect(lockRow(me.page, 'a')).toHaveCount(0);
    await picture(me.page, 'settings-off-one-away', { tall: true });
    await ask('start b-engine');
    await locks('b', 'off');
    await expect(lockRow(me.page, 'b')).toHaveCount(0, { timeout: 90_000 });
    const other = await seat();
    await open(other.page, t);
    await expect((await resourceFrame(other.page, t)).locator('.lem-test-rows')).toContainText(word, {
      timeout: 20_000,
    });
    expect(other.device.signed).toBe(0);
  });

  test('turned off, and on again on another device: a passkey of the old lock is never asked for, and one of the new lock opens it', async ({
    seat,
  }) => {
    test.setTimeout(420_000);
    const mac = await seat();
    await turnOn(mac);
    const old = await mac.device.passkeys();
    await openSettings(mac.page, 'Lock');
    await lockSection(mac.page).getByRole('button', { name: 'Turn off' }).click();
    await mac.page
      .getByRole('dialog', { name: 'Turn off Lock?' })
      .getByRole('button', { name: 'Turn off Lock' })
      .click();
    for (const m of ['a', 'b', 'c'] as const) await locks(m, 'off');
    await expect
      .poll(async () => (await mac.device.passkeys()).length, { message: 'passkeys of the lock that is off' })
      .toBe(0);
    await mac.page.getByRole('dialog').getByRole('button', { name: 'Done' }).click({ timeout: 60_000 });
    // As in a password manager that cannot be told.
    await mac.device.add(old);

    const phone = await seat();
    await turnOn(phone);
    const t = await createTerminal(phone.page, await machineId(phone.page, 'a'));
    await openFromMachine(mac.page, unnamed(t));
    await expect(unlockCard(mac.page)).toBeVisible({ timeout: 60_000 });
    await go(mac.page, '/');
    const touches = mac.device.signed;
    for (let i = 0; i < 2; i++) {
      await unlockFails(mac.page);
      await expect(unlockCard(mac.page).getByRole('alert')).toHaveText('No passkey was used.');
    }
    expect(mac.device.signed, 'touches of the old passkey').toBe(touches);
    await phone.device.syncTo(mac.device);
    await unlock(mac);

    // A browser that knows no lock asks for those of the lock its machines show it.
    const cold = await seat();
    await cold.device.add(old);
    await openFromMachine(cold.page, unnamed(t));
    await expect(unlockCard(cold.page)).toBeVisible({ timeout: 60_000 });
    await unlockFails(cold.page);
    await expect(unlockCard(cold.page).getByRole('alert')).toHaveText('No passkey was used.');
    expect(cold.device.signed, 'touches of the old passkey').toBe(0);
    await ignoreNames(cold.page);
    await unlockFails(cold.page);
    await expect(unlockCard(cold.page).getByRole('alert')).toHaveText(
      'That passkey is for a different lock. Try again.',
    );
    await picture(cold.page, 'unlock-other-passkey');
    const before = cold.device.signed;
    await cold.page.reload();
    await expect(unlockCard(cold.page)).toBeVisible({ timeout: 60_000 });
    await phone.device.syncTo(cold.device);
    await unlockButton(cold.page).click();
    await expect(unlockButton(cold.page)).toHaveCount(0, { timeout: 30_000 });
    expect(cold.device.signed - before, 'touches of the new passkey').toBe(1);
  });

  test('a passkey that does not say which lock it is of: one press where it signed for the lock, two where it did not', async ({
    seat,
  }) => {
    test.setTimeout(420_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    const [first] = await me.device.passkeys();
    if (first === undefined) throw new Error('no passkey');
    const cold = async (passkey: Credential) => {
      const s = await seat();
      await s.device.add([passkey]);
      await openFromMachine(s.page, unnamed(t));
      await expect(unlockCard(s.page)).toBeVisible({ timeout: 60_000 });
      return { page: s.page, named: await keepSilent(s.page) };
    };
    const one = await cold(first);
    await unlockButton(one.page).click();
    await expect(unlockButton(one.page)).toHaveCount(0, { timeout: 30_000 });
    expect(await one.named()).toEqual([1]);

    const two = await cold(await addPasskey(me, first));
    await unlockFails(two.page);
    await expect(unlockCard(two.page).getByRole('alert')).toHaveText('Use your passkey once more.');
    await picture(two.page, 'unlock-again');
    await unlockButton(two.page).click();
    await expect(unlockButton(two.page)).toHaveCount(0, { timeout: 30_000 });
    expect(await two.named()).toEqual([2, 0]);
  });

  test('no longer offered: the machines still refuse a browser with no passkey, and one that has it unlocks and turns Lock off', async ({
    owner,
    seat,
  }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    await ask('offer-lock false');
    try {
      // A page learns of a machine that comes back only once somebody returns to it.
      await allOnline(me.page);
      await signOut(me.page);
      await expect(me.page.getByRole('link', { name: 'Sign in with Test IdP' })).toBeVisible({ timeout: 60_000 });
      const other = await seat();
      const a = door('a');
      await openFromMachine(other.page, unnamed(t));
      await a.refused();
      a.letNobodyIn();

      await signIn(me.page, owner);
      await unlock(me);
      await open(me.page, t);
      await openSettings(me.page, 'Lock');
      await lockSection(me.page).getByRole('button', { name: 'Turn off' }).click();
      await me.page
        .getByRole('dialog', { name: 'Turn off Lock?' })
        .getByRole('button', { name: 'Turn off Lock' })
        .click();
      for (const m of ['a', 'b', 'c'] as const) await locks(m, 'off');
      await me.page.goto(`${D}/settings/lock`);
      await expect(me.page).toHaveURL(`${D}/settings`);
      await expect(settingsList(me.page).getByRole('link', { name: 'Account' })).toBeVisible();
      await expect(settingsList(me.page).getByRole('link', { name: 'Lock' }), 'the page that offers to turn Lock on').toHaveCount(0);
    } finally {
      await ask('offer-lock true');
    }
  });
});

async function ownTabButton(page: Page, t: Res): Promise<Locator> {
  await choosePane(page, t);
  const button = paneHead(page, t).getByRole('button', { name: 'Open in its own tab' });
  await expect(button).toBeEnabled();
  return button;
}

/** The terminal in a browser tab of its own, from its pane's header. */
async function ownTab({ context, page }: Seat, t: Res): Promise<Page> {
  const button = await ownTabButton(page, t);
  const opened = context.waitForEvent('page');
  await button.click();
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

async function live(p: Page): Promise<void> {
  await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
}

test.describe('a tab of its own', () => {
  test('opened, reloaded, and opened cold in a browser that must unlock first', async ({ seat }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    await showPane(me.page, t);
    // It asks for the machine's list once its pane has gone to the tab.
    const mine = listRequests(me.page);
    const touches = me.device.signed;
    const own = await ownTab(me, t);
    await live(own);
    await own.reload();
    await live(own);
    expect(me.device.signed, 'a touch for the tab, in a browser that had unlocked').toBe(touches);

    const address = `${(await originOf(me.page, t)).replace(/^https:\/\/[ar]/, 'https://t')}/`;
    const cold = await seat();
    await me.device.syncTo(cold.device);
    const a = door('a', mine);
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
      const button = await ownTabButton(me.page, t);
      const opened = me.context.waitForEvent('page');
      await button.click();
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
  test('named as Lock is turned on and renamed in another browser: every browser that unlocked and each machine say the name, and the control plane hears none', async ({
    seat,
  }) => {
    test.setTimeout(300_000);
    const me = await seat();
    const heard = overheard(me.context);
    const [name, next] = [uniq('Home'), uniq('Family')];
    await turnOn(me, { name });
    await expect(passkeyRows(me.page)).toContainText(name);
    for (const m of ['a', 'b', 'c'] as const) await statusSays(m, new RegExp(name));
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));

    const other = await seat();
    heard.push(...overheard(other.context));
    await openSettings(other.page, 'Lock');
    await expect(other.page.getByText(name)).toHaveCount(0);
    await me.device.syncTo(other.device);
    await unlockAnew(other, t);
    await openSettings(other.page, 'Lock');
    await expect(passkeyRows(other.page)).toContainText(name, { timeout: 60_000 });
    await picture(other.page, 'passkeys-named', { tall: true });
    await renamePasskey(other, passkeyRows(other.page).first(), next);
    for (const m of ['a', 'b', 'c'] as const) await statusSays(m, new RegExp(next));
    // A rename ends nothing.
    await go(me.page, '/');
    await expect(unlockButton(me.page)).toHaveCount(0);
    await openSettings(me.page, 'Lock');
    await expect(passkeyRows(me.page)).toContainText(next, { timeout: 60_000 });

    await ask('dump control meter');
    heard.push(log('control-meter.log'));
    expect(heard.length).toBeGreaterThan(20);
    for (const n of [name, next])
      for (const as of ['utf8', 'base64url'] as const)
        expect(
          heard.some((x) => x.includes(Buffer.from(n).toString(as).replace(/.$/, ''))),
          `the control plane was told ${n} as ${as}`,
        ).toBe(false);
  });

  test('of a lock from before names: it opens as it was, is given none while one machine cannot read them, and is then renamed and joined by another', async ({
    seat,
  }) => {
    test.setTimeout(420_000);
    const before = await seat();
    const t = await createTerminal(before.page, await machineId(before.page, 'a'));
    await ask('make-old-lock a');
    for (const m of ['a', 'b', 'c'] as const) {
      await ask(`old-lock ${m}`);
      await locks(m, 'on');
    }
    const id = await lockId('a');
    const old = JSON.parse(log('old-lock-passkey.json')) as Credential;
    const me = await seat();
    await me.device.add([old]);
    await unlockAnew(me, t);
    await open(me.page, t);

    await olderEngineB(12, async () => {
      await allOnline(me.page);
      await openSettings(me.page, 'Lock');
      await passkeyRows(me.page)
        .first()
        .getByRole('button', { name: /^Rename / })
        .click();
      const dialog = me.page.getByRole('dialog', { name: 'Rename passkey' });
      await expect(dialog.getByRole('list', { name: 'Update these machines first.' })).toContainText(MACHINES.b, {
        timeout: 60_000,
      });
      await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
      await picture(me.page, 'passkey-rename-waits');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      // The rest goes on, in what the machine from before names reads.
      await addPasskey(me, old);
      await expect(passkeyRows(me.page)).toHaveCount(2);
      const at = await head('a');
      await expect.poll(() => head('b'), { timeout: 60_000, message: 'the head of b' }).toBe(at);
    });
    await allOnline(me.page);

    await openSettings(me.page, 'Lock');
    await renamePasskey(me, passkeyRows(me.page).first(), 'Family');
    for (const m of ['a', 'b', 'c'] as const) {
      await statusSays(m, /Family/);
      expect(await lockId(m), 'the lock is the one it was').toBe(id);
    }
    await addPasskey(me, old, 'Work phone');
    await expect(passkeyRows(me.page)).toHaveCount(3);
    await picture(me.page, 'passkeys-three', { tall: true });
    for (const m of ['a', 'b', 'c'] as const) await statusSays(m, /Work phone/);
    await open(me.page, t);
    await marked(me.page, t);
  });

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
    await expect(tab(lost.page, t), "the lost device's session outlived its passkey").not.toHaveAttribute(
      'data-status',
      'open',
      { timeout: 30_000 },
    );
    for (const s of [me, lost]) await s.page.goto('about:blank');
    await ask('start b-engine');
    await expect
      .poll(() => head('b'), { timeout: 60_000, message: 'the removal reaches b with no page of Lem open' })
      .toBe(await head('a'));
    await go(me.page, '/settings/lock');
    await expect(list.getByRole('listitem')).toHaveCount(1);
    await expect(stillOpens, 'machines that have not taken the removal').toHaveCount(0, { timeout: 90_000 });
    await picture(me.page, 'passkeys-removal-taken', { tall: true });

    const a = door('a');
    await go(lost.page, '/');
    await unlockFails(lost.page);
    a.letNobodyIn();

    const third = await seat();
    await third.device.add([second]);
    await unlockAnew(third, t);
    await open(third.page, t);
  });

  // The browser that is told has only what a machine signed: its own page asks for the terminal, and the
  // machine lets it in no sooner than it has read the Change.
  test('one browser adds a passkey: the others are told before a changed machine opens, each until its own press, and one of them removes it', async ({
    seat,
  }) => {
    test.setTimeout(420_000);
    const me = await seat();
    await turnOn(me);
    const [first] = await me.device.passkeys();
    if (first === undefined) throw new Error('no passkey');
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    const bar = (page: Page) => page.getByTestId('lock-notice');
    const others = [await seat(), await seat()] as const;
    for (const s of others) {
      await me.device.syncTo(s.device);
      await unlockAnew(s, t);
      await expect(bar(s.page)).toHaveCount(0);
    }
    const [one, two] = others;

    await addPasskey(me, first);
    await expect(bar(me.page)).toHaveCount(0);
    // The terminal it has open stays so: the machine asks anew of a new connection alone.
    await one.page.addInitScript(() => {
      const w = window as { toldFirst?: boolean };
      new MutationObserver(() => {
        if (w.toldFirst !== undefined || document.querySelector('[data-status="open"]') === null) return;
        w.toldFirst = document.querySelector('[data-testid="lock-notice"]') !== null;
      }).observe(document, { subtree: true, childList: true, attributes: true });
    });
    await one.page.reload();
    await open(one.page, t);
    await expect(bar(one.page)).toContainText('Passkey added');
    const toldFirst = await one.page.evaluate(() => (window as { toldFirst?: boolean }).toldFirst);
    expect(toldFirst, 'told by the time the terminal opened').toBe(true);
    await picture(one.page, 'notice-workspace');
    await go(one.page, '/');
    await picture(one.page, 'notice-home');

    await two.page.reload();
    await expect(bar(two.page), 'told with nothing opened').toContainText('Passkey added', { timeout: 60_000 });
    await bar(two.page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(bar(two.page)).toHaveCount(0);
    await one.page.reload();
    await expect(bar(one.page), 'dismissed in another browser').toContainText('Passkey added');

    await bar(one.page).getByRole('button', { name: 'Review' }).click();
    const list = one.page.getByRole('list', { name: 'Passkeys', exact: true });
    const added = list.getByRole('listitem').filter({ hasText: 'New' });
    await expect(added).toHaveCount(1);
    await expect(bar(one.page)).toHaveCount(0);
    await picture(one.page, 'notice-review', { tall: true });
    await added.getByRole('button', { name: /^Remove / }).click();
    await one.page.getByRole('alertdialog').getByRole('button', { name: 'Remove passkey' }).click();
    await one.page
      .getByRole('dialog', { name: 'Passkey removed' })
      .getByRole('button', { name: 'Done' })
      .click({ timeout: 60_000 });
    await expect(list.getByRole('listitem')).toHaveCount(1);
    await expect(bar(one.page)).toHaveCount(0);
    await me.page.reload();
    await expect(bar(me.page), 'the browser that added it').toContainText('Passkey removed', { timeout: 60_000 });
    await two.page.reload();
    await expect(bar(two.page)).toContainText('Passkey removed', { timeout: 60_000 });
  });

  test('a machine taken out of the network while the control plane keeps that from another: the other one is named until it has the change', async ({
    seat,
  }) => {
    test.setTimeout(400_000);
    const all = ['a', 'b', 'c'] as const;
    const me = await seat();
    const { page } = me;
    await turnOn(me);
    const card = page.getByRole('list', { name: 'In your network' });
    const row = (m: MachineName) => card.getByRole('listitem').filter({ hasText: MACHINES[m] });
    const touch = async () => {
      const use = page.getByRole('button', { name: 'Use passkey', exact: true });
      await expect(use).not.toHaveAttribute('aria-disabled', 'true');
      await use.click();
      await expect(use).toHaveCount(0, { timeout: 60_000 });
    };
    for (const m of all) await row(m).getByRole('switch').click();
    await touch();
    await expect(card.getByText('Waiting for a change')).toHaveCount(0, { timeout: 60_000 });
    for (const m of all) await statusSays(m, new RegExp(await machineId(page, 'c')));

    // Connected at a version from before there were lists, a machine is asked nothing of its own and is brought none.
    await startAs('b', 16);
    await expect(lockRow(page, 'b')).toContainText('Locked', { timeout: 60_000 });
    await row('c').getByRole('switch').click();
    await touch();
    await expect(row('b')).toContainText('Waiting for a change', { timeout: 60_000 });
    for (const m of ['a', 'c'] as const) await expect(row(m)).not.toContainText('Waiting for a change');
    await page.reload();
    await expect(row('b')).toContainText('Waiting for a change', { timeout: 60_000 });
    await expect(lockRow(page, 'b')).toContainText('Locked', { timeout: 60_000 });
    await expect(row('b')).toContainText('Waiting for a change');
    expect((await lockStatus('b')).text, 'b still lets c in').toContain(await machineId(page, 'c'));

    await startAs('b', null);
    await allOnline(page);
    await page.reload();
    await expect(card.getByText('Waiting for a change')).toHaveCount(0, { timeout: 90_000 });
    expect((await lockStatus('b')).text).not.toContain(await machineId(page, 'c'));
  });

  test('a service for all machines is reached from another one of the network, and from none that is not in it', async ({
    controlIs,
    owner,
    seat,
  }) => {
    test.setTimeout(600_000);
    const me = await seat();
    const { page } = me;
    await echoForAll(me, owner, 5432);

    await go(page, `/machines/${await machineId(page, 'b')}`);
    const row = page.getByRole('list', { name: 'From other machines' }).getByRole('listitem');
    await expect(row).toContainText('lem connect echo machine-a', { timeout: 60_000 });
    await row.getByRole('switch', { name: 'Local port: echo on machine-a' }).click();
    const ask = page.getByRole('dialog', { name: 'Local port' });
    await ask.getByLabel('Port').fill('15432');
    await ask.getByRole('button', { name: 'Turn on' }).click();
    await expect(row).toContainText('127.0.0.1:15432', { timeout: 60_000 });
    await picture(page, 'from-other-machines', { tall: true });
    const atB = await shellAt(page, 'b');
    await atB.runs(`cd; head -c ${MUCH} /dev/urandom >much; lem connect echo machine-a <much | cmp - much && echo by-com""mand`, 'by-command');
    await atB.runs(`exec 3<>/dev/tcp/127.0.0.1/15432; (cat much >&3 &); head -c ${MUCH} <&3 | cmp - much && echo by-po""rt`, 'by-port');
    await atB.runs(`lem connect echo machine-a < <(echo he""ld; sleep 900); echo en""ded`, 'held');

    // From here on the control plane says that every machine is in the network. And c has no lock and holds all that b
    // does, so its own engine refuses nothing: a alone is left to.
    const liesAt = log('a-engine.log').length;
    await controlIs('lies');
    await expect.poll(() => log('a-engine.log').slice(liesAt), { timeout: 60_000 }).toMatch(/network\.roster .* of 3 machines taken: /);
    await takesOver(me, 'c', await stateOf('b'), 'a');
    const atC = await shellAt(page, 'c');
    const refusedAt = log('a-engine.log').length;
    await atC.runs('lem connect', 'echo');
    await atC.runs('echo thr""ough | lem connect echo machine-a || echo ref""used', 'refused');
    await expect.poll(() => log('a-engine.log').slice(refusedAt)).toMatch(/permit refused: /);

    await switchInNetwork(me, 'b');
    await atB.says('ended');
    await atB.runs('clear; echo thr""ough | lem connect echo machine-a || echo ref""used', 'refused');
    await atB.runs('clear; (exec 3<>/dev/tcp/127.0.0.1/15432; echo thr""ough >&3; grep -m1 thr <&3) || echo not-at-po""rt', 'not-at-port');

    await controlIs('shipped');
    await allOnline(page);
    await switchInNetwork(me, 'b');
    await atB.runs('clear; until echo bac""k | lem connect echo machine-a; do sleep 1; done', 'back');
    await atB.runs('clear; lem connect echo machine-a < <(echo on""ce more; sleep 900); echo en""ded', 'once more');

    await go(page, `/machines/${await machineId(page, 'a')}`);
    await page.getByRole('button', { name: 'Access: echo' }).click();
    const access = page.getByRole('dialog', { name: 'echo' });
    await access.getByRole('switch', { name: 'All machines' }).click();
    await access.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('list', { name: 'Services' })).toContainText('No machine', { timeout: 60_000 });
    await page.keyboard.press('Escape');
    await atB.says('ended');
  });

  // The attack: a control plane that says the removed machine is still in the network, and shows the list from before.
  test('a machine taken out of the network that keeps its access is refused on the signed list alone', async ({
    controlIs,
    owner,
    seat,
  }) => {
    test.setTimeout(600_000);
    const me = await seat();
    const { page } = me;
    await echoForAll(me, owner, 5433);
    const before = await shellAt(page, 'b');
    await before.runs('until echo thr""ough | lem connect echo machine-a; do sleep 1; done', 'through');
    const had = await stateOf('b');

    await controlIs('lies');
    await allOnline(page);
    const removedAt = log('a-engine.log').length;
    await switchInNetwork(me, 'b');
    await expect
      .poll(() => log('a-engine.log').slice(removedAt), { timeout: 60_000 })
      .toMatch(/lock\.roster .*list of machines taken: false/);

    // The terminal is left first: as it stops, the engine would write its own state over the one put back.
    await page.goto('about:blank');
    await page.goto(`${D}/machines`);
    await takesOver(me, 'b', had, 'a');
    const after = await shellAt(page, 'b');
    const refusedAt = log('a-engine.log').length;
    await after.runs('lem connect', 'echo');
    await after.runs('echo thr""ough | lem connect echo machine-a || echo ref""used', 'refused');
    await expect.poll(() => log('a-engine.log').slice(refusedAt)).toMatch(/permit refused: /);
  });

  test('with either side from before machines reached each other, terminals work and nothing of it is shown', async ({
    controlIs,
    seat,
  }) => {
    test.setTimeout(400_000);
    await controlIs('proto16');
    const me = await seat();
    const { page } = me;
    await allOnline(page);
    await turnOn(me);
    const nothing = async (m: MachineName) => {
      await go(page, `/machines/${await machineId(page, m)}`);
      await expect(page.getByRole('heading', { name: 'Terminals' })).toBeVisible();
      await marked(page, await createTerminal(page, await machineId(page, m)));
      await go(page, `/machines/${await machineId(page, m)}`);
      await expect(page.getByText(/Services|From other machines|All machines/)).toHaveCount(0);
    };
    for (const m of ['a', 'b'] as const) await nothing(m);
    await openSettings(page, 'Lock');
    await expect(lockRow(page, 'a')).toContainText('Locked');
    await expect(page.getByText(/in your network|Keep access/i)).toHaveCount(0);

    await startAs('b', 16);
    try {
      await controlIs('shipped');
      await allOnline(page);
      await page.reload();
      await go(page, `/machines/${await machineId(page, 'a')}`);
      await expect(page.getByRole('button', { name: 'Add service' })).toBeVisible({ timeout: 60_000 });
      await nothing('b');
    } finally {
      await startAs('b', null);
    }
  });

  test('changed in two browsers while different machines are off: the machine is named, and put right by hand', async ({
    owner,
    seat,
  }) => {
    test.setTimeout(400_000);
    const me = await seat();
    await turnOn(me);
    const [first] = await me.device.passkeys();
    if (first === undefined) throw new Error('no passkey');
    const t = await createTerminal(me.page, await machineId(me.page, 'b'));
    const other = await seat();
    await me.device.syncTo(other.device);
    await unlockAnew(other, t);
    // Else it hears of the first change while it is made.
    await other.page.goto('about:blank');

    await ask('stop b-engine');
    await addPasskey(me, first);
    await me.page.goto('about:blank');
    for (const m of ['a', 'c'] as const) await ask(`stop ${m}-engine`);
    await other.page.goto(`${D}/`);
    await openSettings(other.page, 'Lock');
    await expect(lockRow(other.page, 'b')).toContainText('Offline', { timeout: 30_000 });
    // An engine that takes the control plane's copy would hear of the first change as it connects.
    await olderEngineB(15, async () => {
      await expect(lockRow(other.page, 'b')).toContainText('Locked', { timeout: 90_000 });
      await addPasskey(other, first);
    });
    for (const m of ['a', 'c'] as const) await ask(`start ${m}-engine`);

    await me.page.goto(`${D}/`);
    await openSettings(me.page, 'Lock');
    await expect(lockRow(me.page, 'b')).toContainText('Has different passkeys', { timeout: 90_000 });
    const theirs = me.page
      .getByRole('list', { name: 'Passkeys', exact: true })
      .getByRole('listitem')
      .filter({ hasText: 'Not on every machine' });
    await expect(theirs).toContainText(MACHINES.b);
    await picture(me.page, 'settings-split', { tall: true });
    await go(me.page, '/');
    const notice = me.page.getByTestId('split-machines');
    const sides = notice.getByRole('list', { name: 'Machines' });
    await expect(sides).toHaveCount(2);
    for (const m of ['a', 'c'] as const) await expect(sides.first()).toContainText(MACHINES[m]);
    await expect(sides.last()).toHaveText(MACHINES.b);
    for (const list of await notice.getByRole('list', { name: 'Passkeys', exact: true }).all()) {
      await expect(list.getByRole('listitem')).toHaveCount(2);
      await expect(list.getByRole('listitem').filter({ hasText: 'only here' })).toHaveCount(1);
    }
    await picture(me.page, 'home-split');

    await addAgain(me.page, 'b', owner);
    await expect.poll(() => head('b'), { timeout: 60_000, message: 'one history' }).toBe(await head('a'));
    expect(await head('c')).toBe(await head('a'));
    await me.page.goto(`${D}/`);
    await expect(notice).toHaveCount(0);

    // The browser that made the other change still has the machine that was removed, and can forget it.
    await other.page.goto(`${D}/settings/lock`);
    const there = other.page.getByTestId('split-machines');
    await expect(there.getByRole('list', { name: 'Machines' }).last()).toContainText(MACHINES.b, { timeout: 90_000 });
    await expect(lockSection(other.page).getByRole('button', { name: 'Turn off' })).toHaveCount(0);
    await there.getByRole('button', { name: /^Forget / }).click();
    await expect(there.getByText("If this browser's list is the wrong one")).toBeVisible();
    await picture(other.page, 'settings-split-browser', { tall: true });
    const cdp = await other.context.newCDPSession(other.page);
    await other.page.goto('about:blank');
    await cdp.send('Storage.clearDataForOrigin', { origin: D, storageTypes: 'all' });
    await other.context.clearCookies();
    await other.device.drop();
    await other.device.add([first]);
    const again = await createTerminal(me.page, await machineId(me.page, 'b'));
    await signIn(other.page, owner);
    await unlockAnew(other, again);
    await open(other.page, again);
  });

  test('a terminal is cut off while the person types: nothing they type presses anything, and one press asks for the passkey', async ({
    seat,
  }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    const [first] = await me.device.passkeys();
    if (first === undefined) throw new Error('no passkey');
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    const other = await seat();
    await me.device.syncTo(other.device);
    await unlockAnew(other, t);
    await open(other.page, t);

    const second = await addPasskey(me, first);
    for (const d of [me.device, other.device]) {
      await d.drop();
      await d.add([second]);
    }
    await marked(other.page, t);
    const pressed = await other.page.evaluateHandle(() => {
      const seen = { clicks: 0, asked: 0 };
      addEventListener('click', () => seen.clicks++, true);
      const real = navigator.credentials.get.bind(navigator.credentials);
      navigator.credentials.get = (options) => {
        seen.asked++;
        return real(options);
      };
      return seen;
    });
    const button = unlockButton(other.page);
    const nothingPressed = async () => {
      expect(await pressed.jsonValue(), 'what the keys pressed').toEqual({ clicks: 0, asked: 0 });
      await expect(button).toBeVisible();
      await expect(button).not.toBeFocused();
    };

    await me.page
      .getByRole('list', { name: 'Passkeys', exact: true })
      .getByRole('listitem')
      .first()
      .getByRole('button', { name: /^Remove / })
      .click();
    await expect(me.page.getByTestId('passkey-code')).toBeVisible();
    await me.page.getByRole('alertdialog').getByRole('button', { name: 'Remove passkey' }).click();

    await expect(button).toBeVisible({ timeout: 60_000 });
    const keys = other.page.keyboard;
    // No Tab among them: it takes the focus out of the terminal's frame, so the button would get ready even
    // on a page that leaves the keys there.
    await keys.type('cd fo');
    await keys.press('Enter');
    await keys.type('l');
    await keys.press('Enter');
    await keys.press('Space');
    await nothingPressed();

    await expect(button, 'ready with nothing pressed before').not.toHaveAttribute('aria-disabled', 'true');
    await keys.press('Enter');
    await keys.press('Space');
    await nothingPressed();

    await button.click();
    await open(other.page, t);
    expect((await pressed.jsonValue()).asked, 'asked for the passkey').toBe(1);
  });

  test('the other browsers signed out: their terminal and its own tab end, and they need the passkey again', async ({
    owner,
    seat,
  }) => {
    test.setTimeout(400_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    // Its own pane would connect again at once, with its new pass, and be taken for somebody let in.
    await me.page.goto(`${D}/`);
    const mine = listRequests(me.page);
    const other = await seat();
    await me.device.syncTo(other.device);
    await unlockAnew(other, t);
    await open(other.page, t);
    const own = await ownTab(other, t);
    await live(own);
    // Its unlocked dashboard is not needed for that: the tab opens again by itself.
    await own.reload();
    await live(own);

    await openSettings(me.page, 'Security');
    const press = me.page.getByRole('button', { name: 'Sign out other browsers', exact: true });
    await press.click();
    const ask = me.page.getByRole('alertdialog', { name: 'Sign out other browsers?' });
    // This control plane calls a sign-in recent for a minute, and this one is older or about to be.
    const stale = me.page.getByRole('alertdialog', { name: 'Sign in again first' });
    const answered = ask.locator('button[data-arm="sign-out"]:enabled');
    await expect(answered.or(stale)).toBeVisible();
    if (await stale.isVisible()) {
      await stale.getByRole('button', { name: 'Sign in again' }).click();
      await me.page.locator(`button[data-sub="${owner}"]`).click();
      await press.click();
      await expect(answered).toBeVisible();
    }
    await picture(me.page, 'sign-out-others');
    const a = door('a', mine);
    await ask.getByRole('button', { name: 'Sign out others' }).click();
    const over = me.page.getByRole('dialog', { name: 'Other browsers need your passkey again' });
    await expect(over).toBeVisible({ timeout: 60_000 });
    await expect(over).toContainText('Your other sign-ins have ended', { timeout: 60_000 });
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
    await signIn(other.page, owner);
    await openFromMachine(other.page, unnamed(t));
    // It is still marked as open in its own tab.
    await workspace(other.page).getByTestId('pane-elsewhere').getByRole('button', { name: 'Use here' }).click();
    await expect(unlockCard(other.page)).toBeVisible({ timeout: 60_000 });
    await expect(tab(other.page, t)).not.toHaveAttribute('data-status', 'open');
    // Nor does the sign-in alone bring the tab back: it has lost its own leave.
    await own.goto(`${(await originOf(other.page, t)).replace(/^https:\/\/[ar]/, 'https://t')}/`);
    await own.getByRole('button', { name: 'Sign in', exact: true }).click();
    // The page may ask whether to open it before it has read that this browser needs the passkey.
    const confirm = own.getByTestId('own-tab-confirm').getByRole('button', { name: 'Open', exact: true });
    await expect(confirm.or(unlockButton(own))).toBeVisible({ timeout: 45_000 });
    if (await confirm.isVisible()) await confirm.click();
    await expect(unlockButton(own)).toBeVisible({ timeout: 45_000 });
    a.letNobodyIn();
    const touches = other.device.signed;
    await unlockButton(own).click();
    await live(own);
    await open(other.page, t);
    await expect.poll(() => other.device.signed - touches, { message: 'one touch for the tab and the pane' }).toBe(1);
  });
});

test.describe('a passkey on this device', () => {
  const offer = (page: Page): Locator => page.getByTestId('passkey-offer-here');
  const shoot = (page: Page, state: string, tall = false) => picture(page, state, { tall, widths: [360, 390, 1280] });

  test('unlocked with a phone, a browser is offered a passkey of its own, adds it with one more scan, and needs the phone no more', async ({
    seat,
    owner,
  }) => {
    test.setTimeout(420_000);
    const first = await seat();
    await turnOn(first);
    const t = await createTerminal(first.page, await machineId(first.page, 'a'));
    const mac = await seat();
    const phone = await Device.of(mac.context, { phone: true });
    await first.device.syncTo(phone);

    await openFromMachine(mac.page, unnamed(t));
    await expect(unlockCard(mac.page)).toBeVisible({ timeout: 60_000 });
    await unlockButton(mac.page).click();
    await expect(unlockCard(mac.page)).toHaveCount(0, { timeout: 30_000 });
    await open(mac.page, t);
    await expect(offer(mac.page), 'the offer in the way of what was opened').toHaveCount(0);
    await go(mac.page, '/');
    await expect(offer(mac.page)).toBeVisible();
    const was = mac.page.viewportSize();
    for (const width of [320, 360, 390]) {
      await mac.page.setViewportSize({ width, height: 800 });
      const [row, add] = [await offer(mac.page).boundingBox(), await offer(mac.page).getByRole('button', { name: 'Add' }).boundingBox()];
      if (width >= 360) expect(row?.height, `one row at ${width} px`).toBe(add?.height);
      const over = await offer(mac.page).evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(over, `nothing past the edge at ${width} px`).toBeLessThanOrEqual(0);
    }
    if (was !== null) await mac.page.setViewportSize(was);
    await shoot(mac.page, 'offer-home');
    await openSettings(mac.page, 'Lock');
    await expect(offer(mac.page)).toBeVisible();
    await shoot(mac.page, 'offer-settings', true);

    await offer(mac.page).getByRole('button', { name: 'Add' }).click();
    const ready = mac.page.getByRole('dialog', { name: 'Add passkey' }).getByRole('button', { name: 'Create passkey' });
    await expect(ready).toBeEnabled({ timeout: 70_000 });
    await shoot(mac.page, 'offer-ready');
    const scans = phone.signed;
    await createPasskey(mac.page);
    const made = mac.page.getByRole('dialog', { name: 'Passkey created' });
    await expect(made).toBeVisible({ timeout: 30_000 });
    await expect(made.getByRole('button', { name: 'Use passkey' })).toHaveAttribute('aria-disabled', 'false');
    await shoot(mac.page, 'offer-created');
    expect(phone.signed, 'a scan nobody pressed for').toBe(scans);
    expect(await mac.device.passkeys(), 'made on this device').toHaveLength(1);

    await phone.refuse();
    await made.getByRole('button', { name: 'Use passkey' }).click();
    await expect(made.getByRole('alert')).toHaveText('No passkey was used.', { timeout: 60_000 });
    await shoot(mac.page, 'offer-scan-failed');
    await phone.grant();
    await made.getByRole('button', { name: 'Use passkey' }).click();
    const added = mac.page.getByRole('dialog', { name: 'Passkey added', exact: true });
    await expect(added).toBeVisible({ timeout: 60_000 });
    await shoot(mac.page, 'offer-added');
    expect(mac.device.signed, 'the new passkey signed for itself').toBe(0);
    await added.getByRole('button', { name: 'Done' }).click();
    await expect(offer(mac.page)).toHaveCount(0);
    await expect(mac.page.getByRole('list', { name: 'Passkeys', exact: true }).getByRole('listitem')).toHaveCount(2);
    await shoot(mac.page, 'offer-list', true);

    await signOut(mac.page);
    await phone.layDown();
    await signIn(mac.page, owner);
    const used = phone.signed;
    await unlockButton(mac.page).click();
    await expect(unlockButton(mac.page)).toHaveCount(0, { timeout: 30_000 });
    expect(phone.signed, 'the phone was asked for again').toBe(used);
    await expect(offer(mac.page)).toHaveCount(0);
    await open(mac.page, t);
    expect(await mac.device.passkeys(), 'the good one is still there').toHaveLength(1);
  });

  test('a passkey that never joined the lock does not linger, whether the person stopped or the page ended', async ({
    seat,
  }) => {
    test.setTimeout(420_000);
    const me = await seat(undefined, { synced: false });
    const held = () => me.device.passkeys().then((all) => all.map((c) => c.credentialId));
    const again = async () => {
      await me.page.close();
      me.page = await me.context.newPage();
      await me.device.ready(me.page);
      await go(me.page, '/');
    };

    // The page ends between the two touches that turn Lock on.
    await openSettings(me.page, 'Lock');
    await lockSection(me.page).getByRole('button', { name: 'Turn on Lock' }).click();
    await me.page.getByRole('dialog', { name: 'Turn on Lock' }).getByRole('button', { name: 'Create passkey' }).click({ timeout: 70_000 });
    await expect(me.page.getByRole('dialog', { name: 'Passkey created' })).toBeVisible({ timeout: 30_000 });
    expect(await held()).toHaveLength(1);
    await again();
    await openSettings(me.page, 'Lock');
    await lockSection(me.page).getByRole('button', { name: 'Turn on Lock' }).click();
    await expect.poll(held, { timeout: 60_000, message: 'the passkey of the lock that never began' }).toEqual([]);
    await me.page.getByRole('dialog', { name: 'Turn on Lock' }).getByRole('button', { name: 'Cancel' }).click();
    await turnOn(me);
    const good = await me.device.passkeys();

    // Its only passkey cannot sync.
    const second = () => me.page.getByTestId('passkey-offer-second');
    await expect(second()).toBeVisible();
    await shoot(me.page, 'offer-second', true);
    const phone = await Device.of(me.context, { phone: true });
    await me.device.layDown();
    const onPhone = () => phone.passkeys().then((all) => all.length);
    const make = async () => {
      await createPasskey(me.page);
      const made = me.page.getByRole('dialog', { name: 'Passkey created' });
      await expect(made).toBeVisible({ timeout: 30_000 });
      expect(await onPhone()).toBe(1);
      return made;
    };
    await second().getByRole('button', { name: 'Add' }).click();
    await (await make()).getByRole('button', { name: 'Cancel' }).click();
    const left = me.page.getByRole('dialog', { name: 'Passkey not added' });
    await expect(left).toBeVisible();
    await shoot(me.page, 'offer-left');
    await expect.poll(onPhone, { message: 'the passkey that was given up' }).toBe(0);
    await left.getByRole('button', { name: 'Done' }).click();

    await second().getByRole('button', { name: 'Add' }).click();
    await make();
    await again();
    await openSettings(me.page, 'Lock');
    await me.page.getByRole('button', { name: 'Add passkey', exact: true }).click();
    await expect.poll(onPhone, { timeout: 60_000, message: 'the passkey of the page that ended' }).toBe(0);
    await me.page.getByRole('dialog', { name: 'Add passkey' }).getByRole('button', { name: 'Cancel' }).click();
    expect(await held(), 'the passkey of the lock').toEqual(good.map((c) => c.credentialId));

    await second().getByRole('button', { name: 'Not now' }).click();
    await expect(second()).toHaveCount(0);
    await me.page.reload();
    await expect(me.page.getByRole('list', { name: 'Passkeys', exact: true })).toBeVisible();
    await expect(second()).toHaveCount(0);
  });
});

test.describe('a browser the person does not trust', () => {
  const stopTrusting = async (page: Page) => {
    await openSettings(page, 'Security');
    await page.getByRole('button', { name: 'Stop trusting' }).click();
    await expect(page.getByRole('button', { name: 'Trust this browser' })).toBeVisible({ timeout: 15_000 });
  };

  /** Every page goes, and each cookie that a browser drops as it closes. What is on disk stays. */
  async function closeBrowser(seat: Seat): Promise<void> {
    const rest = (await seat.context.cookies()).filter((c) => c.expires !== -1);
    await Promise.all(seat.context.pages().map((p) => p.close()));
    await seat.context.clearCookies();
    await seat.context.addCookies(rest);
    seat.page = await seat.context.newPage();
    await seat.device.ready(seat.page);
  }

  test('unlocked with a phone, it is in until it closes: whoever signs in there next needs the passkey', async ({
    seat,
    owner,
  }) => {
    test.setTimeout(420_000);
    const home = await seat();
    await turnOn(home);
    const t = await createTerminal(home.page, await machineId(home.page, 'a'));

    const theirs = await seat();
    const phone = await Device.of(theirs.context, { phone: true });
    await home.device.syncTo(phone);
    await stopTrusting(theirs.page);
    await openFromMachine(theirs.page, unnamed(t));
    await expect(unlockCard(theirs.page)).toBeVisible({ timeout: 60_000 });
    await go(theirs.page, '/');
    await expect(unlockCard(theirs.page)).toContainText('after 12 hours at most');
    await picture(theirs.page, 'unlock-untrusted');
    await unlockButton(theirs.page).click();
    await expect(unlockButton(theirs.page)).toHaveCount(0, { timeout: 30_000 });
    await open(theirs.page, t);
    const own = await ownTab(theirs, t);
    await live(own);
    const address = own.url();
    await go(theirs.page, '/');
    await expect(theirs.page.getByTestId('passkey-offer-here')).toHaveCount(0);
    await openSettings(theirs.page, 'Lock');
    await expect(theirs.page.getByRole('list', { name: 'Passkeys', exact: true })).toBeVisible();
    await expect(theirs.page.getByTestId('passkey-offer-here')).toHaveCount(0);
    await theirs.page.reload();
    await expect(theirs.page.getByRole('list', { name: 'Passkeys', exact: true })).toBeVisible();
    expect(await passes(theirs.page), 'the pass is kept over a reload').toBe(1);

    const scans = phone.signed;
    await closeBrowser(theirs);
    await signIn(theirs.page, owner);
    await expect.poll(() => passes(theirs.page), { message: 'passes kept for the next sign-in' }).toBe(0);
    const a = door('a');
    const tabPage = await theirs.context.newPage();
    await tabPage.goto(address);
    const isOver = () => expect(tabPage.getByTestId('tab-ended')).toHaveAttribute('data-end', 'signed_out');
    await isOver();
    await openFromMachine(theirs.page, unnamed(t));
    await expect(unlockCard(theirs.page)).toBeVisible({ timeout: 60_000 });
    await a.refused();
    await expect(tab(theirs.page, t)).not.toHaveAttribute('data-status', 'open');
    await isOver();
    a.letNobodyIn();
    expect(phone.signed, 'a scan nobody pressed for').toBe(scans);
    await unlock({ ...theirs, device: phone });
    await open(theirs.page, t);

    const touches = home.device.signed;
    await closeBrowser(home);
    await go(home.page, '/');
    await open(home.page, t);
    expect(home.device.signed, 'a touch in the browser they trust').toBe(touches);
  });

  const ownDevice = (page: Page) => page.getByRole('dialog', { name: 'Is this your own device?' });
  const askToTurnOn = async (page: Page) => {
    await openSettings(page, 'Lock');
    await lockSection(page).getByRole('button', { name: 'Turn on Lock' }).click();
    await expect(ownDevice(page)).toBeVisible();
  };

  test('their own after all: Lock is turned on once they have signed in again to trust it', async ({
    seat,
    owner,
  }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await stopTrusting(me.page);
    await askToTurnOn(me.page);
    await picture(me.page, 'own-device', { widths: [320, 390, 1280] });
    await ownDevice(me.page).getByRole('button', { name: 'Cancel' }).click();
    await expect(me.page.getByRole('dialog')).toHaveCount(0);
    await expect(lockSection(me.page).getByRole('button', { name: 'Turn on Lock' })).toBeVisible();
    expect(await me.device.passkeys()).toEqual([]);

    await askToTurnOn(me.page);
    await ownDevice(me.page).getByRole('button', { name: "It's my device" }).click({ delay: 50 });
    await me.page.locator(`button[data-sub="${owner}"]`).click({ timeout: 30_000 });
    await expect(me.page.getByRole('dialog', { name: 'Turn on Lock' })).toBeVisible({ timeout: 30_000 });
    await expect(ownDevice(me.page)).toHaveCount(0);
    await picture(me.page, 'own-device-return', { widths: [320, 390, 1280] });
    await finishTurningOn(me);
    for (const m of ['a', 'b', 'c'] as const) await locks(m, 'on');
    await me.page.reload();
    await expect(lockSection(me.page).getByRole('button', { name: 'Turn off' })).toBeVisible({ timeout: 60_000 });
    await expect(me.page.getByRole('dialog')).toHaveCount(0);
  });

  test('not theirs: the passkey goes to their phone, and what the device saved all the same is said', async ({
    seat,
  }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await stopTrusting(me.page);
    // A device that saves it itself whatever it was asked for.
    await me.page.evaluate(() => {
      const { credentials } = navigator;
      const create = credentials.create.bind(credentials);
      credentials.create = (o) => {
        delete o?.publicKey?.authenticatorSelection?.authenticatorAttachment;
        return create(o);
      };
    });
    const elsewhere = () => ownDevice(me.page).getByRole('button', { name: 'Use my phone or security key' }).click();
    const create = () =>
      me.page.getByRole('dialog', { name: 'Turn on Lock' }).getByRole('button', { name: 'Create passkey' }).click({ timeout: 70_000 });
    await askToTurnOn(me.page);
    await elsewhere();
    await create();
    const created = me.page.getByRole('dialog', { name: 'Passkey created' });
    await expect(created).toContainText('This device saved the passkey', { timeout: 30_000 });
    await picture(me.page, 'own-device-saved-here', { widths: [320, 390, 1280] });
    await created.getByRole('button', { name: 'Cancel' }).click();
    await expect(me.page.getByRole('dialog', { name: 'Lock is not on' })).toBeVisible();

    await me.page.reload();
    await me.device.drop();
    const phone = await Device.of(me.context, { phone: true });
    await askToTurnOn(me.page);
    await elsewhere();
    await create();
    await expect(created).toBeVisible({ timeout: 30_000 });
    await expect(created).not.toContainText('This device saved the passkey');
    expect(await phone.passkeys()).toHaveLength(1);
    await created.getByRole('button', { name: 'Use passkey' }).click();
    const done = me.page.getByRole('dialog', { name: /^Lock/ }).getByRole('button', { name: 'Done' });
    await expect(done).toBeVisible({ timeout: 60_000 });
    await done.click();
    for (const m of ['a', 'b', 'c'] as const) await locks(m, 'on');
    await openSettings(me.page, 'Security');
    await expect(me.page.getByRole('button', { name: 'Trust this browser' })).toBeVisible();
    expect(await me.device.passkeys()).toEqual([]);
  });

  const terminals = (page: Page) => page.getByRole('list', { name: 'Terminals' });
  const listed = (page: Page, { label }: Res) =>
    terminals(page).getByRole('button', { name: `Resume ${label}`, exact: true });

  test('no longer trusted: every name is gone at once, and on the next page', async ({ seat }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    await go(me.page, `/machines/${t.machine}`);
    await expect(listed(me.page, t)).toBeVisible();
    // No list is read again: the names go all the same.
    await me.page.route(/\/resources\?/, () => {});
    await stopTrusting(me.page);
    await go(me.page, `/machines/${t.machine}`);
    await expect(listed(me.page, unnamed(t))).toBeVisible();
    await expect(me.page.getByText(t.label)).toHaveCount(0);
    await me.page.unroute(/\/resources\?/);
    await me.page.reload();
    await expect(listed(me.page, unnamed(t))).toBeVisible({ timeout: 60_000 });
    await expect(listed(me.page, t)).toHaveCount(0);
  });

  test('no longer trusted: another tab that has not heard of it gives no name back', async ({ seat }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    const machine = await machineId(me.page, 'a');
    const deaf = await me.context.newPage();
    await deaf.addInitScript(() => {
      BroadcastChannel.prototype.addEventListener = () => {};
      Object.defineProperty(BroadcastChannel.prototype, 'onmessage', { set: () => {} });
    });
    await me.device.ready(deaf);
    await deaf.goto(`${D}/`);
    await allOnline(deaf);
    await go(deaf, `/machines/${machine}`);
    await listsRead(deaf);
    // The secret it asks for makes a key to the names only once it reads the list, after the other tab's delete.
    let read = () => {};
    const stopped = new Promise<void>((r) => (read = r));
    await deaf.route(/\/resources\?/, async (route) => (await stopped, await route.continue()));
    const name = uniq('t');
    const sent = deaf.waitForResponse((r) => new URL(r.url()).pathname === '/v1/operations');
    const making = createTerminal(deaf, machine, name).catch(() => null);
    await sent;
    await stopTrusting(me.page);
    read();
    await making;
    await go(deaf, `/machines/${machine}`);
    await expect(terminals(deaf).getByText(name)).toBeVisible();
    await deaf.close();
    await me.page.reload();
    await go(me.page, `/machines/${machine}`);
    await expect(terminals(me.page).getByRole('button', { name: /^Resume Terminal · / })).toBeVisible({ timeout: 60_000 });
    await expect(terminals(me.page).getByText(name)).toHaveCount(0);
  });

  test('no longer trusted: its unlock of 30 days is over at once', async ({ seat }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    await open(me.page, t);
    const own = await ownTab(me, t);
    await live(own);
    const address = own.url();
    await own.close();
    await paneHead(me.page, t).getByRole('button', { name: 'Use here' }).click();
    await expect(tab(me.page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    await go(me.page, '/');
    await expect(unlockButton(me.page)).toHaveCount(0);
    await stopTrusting(me.page);
    await go(me.page, '/');
    await expect(unlockCard(me.page)).toBeVisible({ timeout: 60_000 });
    expect(await passes(me.page), 'passes kept').toBe(0);
    await me.page.reload();
    await expect(unlockCard(me.page)).toBeVisible({ timeout: 60_000 });
    const a = door('a');
    await openFromMachine(me.page, unnamed(t));
    await expect(unlockCard(me.page)).toBeVisible({ timeout: 60_000 });
    await expect(tab(me.page, t)).not.toHaveAttribute('data-status', 'open');
    const again = await me.context.newPage();
    await again.goto(address);
    await expect(again.getByRole('heading', { name: 'Signed out of Lem' })).toBeVisible({ timeout: 30_000 });
    a.letNobodyIn();
    await unlock(me);
    await open(me.page, t);
  });

  // The attack: a browser with the sign-in alone reads what the agents of a locked machine work on.
  test('its agent sessions are listed after an unlock alone, and go once it is no longer trusted', async ({ seat }) => {
    test.setTimeout(400_000);
    const me = await seat();
    await turnOn(me);
    const a = await machineId(me.page, 'a');
    const t = await createTerminal(me.page, a);
    await open(me.page, t);
    const title = uniq('agent');
    await startAgent(me.page, t, title);

    const next = await seat();
    const { page } = next;
    await me.device.syncTo(next.device);
    const listed = page.getByRole('list', { name: 'Sessions' }).getByRole('listitem').filter({ hasText: title });
    const locked = page.getByText(`${MACHINES.a} is locked. Use your passkey to see its sessions.`);
    const lists = listRequests(page);
    const ofA = () => lists.filter((l) => l.machine === a);
    const nothing = async (most: number) => {
      const engine = door('a');
      const before = ofA().length;
      await go(page, '/');
      await page.reload();
      await expect(locked).toBeVisible({ timeout: 90_000 });
      // wait-ok: that it asks no more has no event to wait for.
      await page.waitForTimeout(5_000);
      await expect(listed).toHaveCount(0);
      expect(ofA().length - before, 'lists asked for by a browser that must unlock').toBeLessThanOrEqual(most);
      engine.letNobodyIn();
    };
    // It never unlocked, so it keeps nothing of the lock: the machine tells each page it loads.
    await nothing(2);
    await picture(page, 'sessions-locked');
    await unlock(next);
    await expect(listed.first()).toBeVisible({ timeout: 90_000 });
    await expect(locked).toHaveCount(0);

    await stopTrusting(page);
    // It knows of the lock.
    await nothing(0);
    await unlock(next);
    await expect(listed.first()).toBeVisible({ timeout: 90_000 });
  });

  test('no longer trusted: its agent sessions are gone at once in each of its tabs, though nothing answers', async ({
    seat,
  }) => {
    test.setTimeout(400_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    await open(me.page, t);
    const title = uniq('agent');
    await startAgent(me.page, t, title);

    const next = await seat();
    const { context, page } = next;
    await me.device.syncTo(next.device);
    const locked = (p: Page) => p.getByText(`${MACHINES.a} is locked. Use your passkey to see its sessions.`);
    const listed = (p: Page) =>
      p.getByRole('list', { name: 'Sessions' }).getByRole('listitem').filter({ hasText: title }).first();
    const connections = (p: Page) => p.frames().filter((f) => f.url().includes('/__bb/machine')).length;
    await go(page, '/');
    await expect(locked(page)).toBeVisible({ timeout: 90_000 });
    await unlock(next);
    await expect(listed(page)).toBeVisible({ timeout: 90_000 });
    const other = await context.newPage();
    await next.device.ready(other);
    await other.goto(`${D}/`);
    await expect(listed(other)).toBeVisible({ timeout: 90_000 });
    await other.keyboard.press('Control+k');
    await other.getByRole('dialog').getByRole('combobox').fill('agent');
    await expect(other.getByRole('dialog').getByRole('option').filter({ hasText: title })).toBeVisible();
    await openSettings(page, 'Security');
    await expect(listed(page)).toBeVisible();
    for (const p of [page, other]) expect(connections(p), 'connections that carry the list').toBeGreaterThan(0);

    const asks = [listRequests(page), listRequests(other)];
    const engine = door('a');
    await context.route(/\/v1\//, () => {});
    await page.getByRole('button', { name: 'Stop trusting' }).click();
    for (const p of [page, other]) {
      await expect.poll(async () => (await p.content()).includes(title), { timeout: 5_000 }).toBe(false);
      await expect.poll(() => connections(p), { timeout: 5_000 }).toBe(0);
    }
    await other.keyboard.press('Escape');
    await expect(locked(other)).toBeVisible();
    await go(page, '/');
    await expect(locked(page)).toBeVisible();
    // wait-ok: that they ask no more has no event to wait for.
    await page.waitForTimeout(5_000);
    for (const p of [page, other]) expect(await p.content()).not.toContain(title);
    expect(asks.flat(), 'lists asked for by a browser that must unlock').toEqual([]);
    engine.letNobodyIn();

    await context.unroute(/\/v1\//);
    await unlock(next);
    for (const p of [page, other]) await expect(listed(p)).toBeVisible({ timeout: 90_000 });
  });

  // The attack: a terminal left open takes what is typed from whoever sits down next.
  test('no longer trusted: its open terminals are gone at once in each of its tabs, though nothing answers, and again', async ({
    seat,
  }) => {
    test.setTimeout(400_000);
    const me = await seat();
    await turnOn(me);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));

    const next = await seat();
    const { context, page } = next;
    await me.device.syncTo(next.device);
    await unlockAnew(next, t);
    await open(page, t);
    const title = uniq('agent');
    await startAgent(page, t, title);
    const other = await context.newPage();
    await next.device.ready(other);
    await other.goto(`${D}/`);
    await open(other, t);
    await typeIn(other, await resourceFrame(other, t), 'typed there\r', 'typed there');
    const origin = await originOf(page, t);
    const inFrames = (p: Page) => p.frames().filter((f) => f.url().startsWith(origin)).length;

    await context.route('**/v1/session/untrust', () => {});
    const engine = door('a');
    const press = async (p: Page) => {
      await openSettings(p, 'Security');
      for (const each of [page, other]) expect(inFrames(each), 'frames of the terminal').toBeGreaterThan(0);
      await context.route(/\/v1\//, () => {});
      await p.getByRole('button', { name: 'Stop trusting' }).click();
      for (const each of [page, other]) await expect.poll(() => inFrames(each), { timeout: 5_000 }).toBe(0);
      for (const each of [page, other]) {
        await go(each, '/workspace');
        await expect(each.getByTestId('pane-locked').getByTestId('unlock-card')).toBeVisible();
      }
      // wait-ok: that none of them comes back has no event to wait for.
      await page.waitForTimeout(5_000);
      for (const each of [page, other]) expect(inFrames(each), 'frames of the terminal').toBe(0);
      await context.unroute(/\/v1\//);
    };
    await press(page);
    await picture(page, 'pane-untrusted');
    engine.letNobodyIn();

    await unlock(next);
    for (const p of [page, other]) await open(p, t);
    // None has heard an answer to the first, so it is offered still.
    await press(other);
    await unlock(next);
    await open(page, t);
    await typeIn(page, await resourceFrame(page, t), 'typed after\r', 'typed after');
  });

  test('the last screen of a terminal shows after a refresh only while the browser is unlocked, and is gone once it is not', async ({
    seat,
  }) => {
    test.setTimeout(400_000);
    const [me, next] = [await seat(), await seat()];
    const { context, page } = next;
    const t = await createTerminal(page, await machineId(page, 'a'));
    const onDisk = (since = 0) =>
      page.evaluate(
        (since) =>
          new Promise<number>((resolve, reject) => {
            const r = indexedDB.open('lem-screens');
            r.onerror = () => reject(r.error);
            r.onsuccess = () => {
              const all = r.result.transaction('screens').objectStore('screens').getAll();
              r.result.close();
              all.onsuccess = () => resolve((all.result as { at: number }[]).filter((s) => s.at >= since).length);
            };
          }),
        since,
      );
    const typed = async (words: string) => {
      await open(page, t);
      await typeIn(page, await resourceFrame(page, t), `echo ${words}\r`, words);
      // The one on disk can be from before the words: one taken after a line more has them.
      const shown = await page.evaluate(() => Date.now());
      await page.keyboard.press('Enter');
      await expect.poll(() => onDisk(shown), { timeout: 30_000 }).toBe(1);
    };
    const inFrame = async (words: string) => {
      const f = await resourceFrame(page, t);
      await expect(f.locator('#terminal')).toHaveClass(/lem-kept/);
      await expect(f.locator('.lem-test-rows')).toContainText(words);
    };

    const before = uniq('before');
    await typed(before);
    await turnOn(me);
    await go(page, '/workspace');
    await page.reload();
    await expect(page.getByTestId('pane-locked').getByTestId('unlock-card')).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => onDisk()).toBe(0);

    await me.device.syncTo(next.device);
    await unlock(next);
    const after = uniq('after');
    await typed(after);
    await context.route('**/v1/connections', () => {});
    await page.reload();
    await inFrame(after);
    // The clock stays past the pass's end for the pages loaded from now on.
    await context.addInitScript((ms) => {
      const { now } = Date;
      Date.now = () => now() + ms;
    }, 31 * 86_400_000);
    await page.reload();
    await expect(page.getByTestId('unlock-card').first()).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => onDisk()).toBe(0);
  });

  test('trusted again after an unlock, then no longer: that unlock is over too, in each of its tabs', async ({ owner, seat }) => {
    test.setTimeout(400_000);
    const me = await seat();
    const { context, page } = me;
    await turnOn(me);
    const t = await createTerminal(page, await machineId(page, 'a'));
    await stopTrusting(page);
    await unlock(me);
    await open(page, t);
    const title = uniq('agent');
    await startAgent(page, t, title);

    await openSettings(page, 'Security');
    await page.getByRole('button', { name: 'Trust this browser' }).click();
    await page.locator(`button[data-sub="${owner}"]`).click();
    await expect(page.getByText('You trust this browser.')).toBeVisible({ timeout: 30_000 });
    await open(page, t);
    const other = await context.newPage();
    await me.device.ready(other);
    await other.goto(`${D}/`);
    await open(other, t);
    const listed = (p: Page) =>
      p.getByRole('list', { name: 'Sessions' }).getByRole('listitem').filter({ hasText: title });
    for (const p of [page, other]) await expect(listed(p).first()).toBeVisible({ timeout: 90_000 });
    const origin = await originOf(page, t);

    await stopTrusting(page);
    await go(page, '/workspace');
    for (const p of [page, other]) {
      await expect(p.getByTestId('pane-locked').getByTestId('unlock-card')).toBeVisible();
      await expect(listed(p)).toHaveCount(0);
      expect(p.frames().filter((f) => f.url().startsWith(origin)), 'frames of the terminal').toEqual([]);
    }
    expect(await passes(page), 'passes kept').toBe(0);
    await unlock(me);
    for (const p of [page, other]) await open(p, t);
  });

  // The attack: whoever comes next loads the page again before the press got through, and it is forgotten.
  test('no longer trusted: a press that did not get through holds in the pages loaded since, and is sent by them', async ({
    seat,
  }) => {
    test.setTimeout(400_000);
    const me = await seat();
    const { context, page } = me;
    await turnOn(me);
    const t = await createTerminal(page, await machineId(page, 'a'));
    await open(page, t);
    const own = await ownTab(me, t);
    await live(own);
    const other = await context.newPage();
    await me.device.ready(other);
    await other.goto(`${D}/`);

    await context.route('**/v1/session/untrust', () => {});
    await openSettings(page, 'Security');
    await page.getByRole('button', { name: 'Stop trusting' }).click();
    const waiting = (p: Page) =>
      p.getByText(
        /^You stopped trusting this browser\. Waiting for that to be confirmed\. Apps and terminals you opened in their own tab can stay unlocked in this browser until /,
      );
    await expect(waiting(page)).toBeVisible();
    await picture(page, 'press-waiting');
    await expect(own.getByTestId('tab-status')).toHaveAttribute('data-status', 'open');
    for (const p of [page, other]) {
      await p.reload();
      await openSettings(p, 'Security');
      await expect(waiting(p)).toBeVisible({ timeout: 30_000 });
      await go(p, '/');
      await expect(unlockCard(p)).toContainText('after 12 hours at most', { timeout: 60_000 });
      await openSettings(p, 'Security');
    }
    expect(await passes(page), 'passes kept').toBe(0);

    await context.unroute('**/v1/session/untrust');
    for (const p of [page, other])
      await expect(p.getByRole('button', { name: 'Trust this browser' })).toBeVisible({ timeout: 30_000 });
    await expect(own.getByRole('heading', { name: 'Signed out of Lem' })).toBeVisible({ timeout: 30_000 });
  });
});

test.describe('a machine added from a browser that never met the lock', () => {
  test.use({ added: ['a', 'b'] });

  test('nothing is added while Lock cannot be checked, then the passkey is asked for and the machine joins the lock', async ({
    seat,
  }) => {
    test.setTimeout(400_000);
    const me = await seat();
    await turnOn(me);
    const next = await seat();
    await me.device.syncTo(next.device);
    const { page } = next;
    await page.route('**/v1/locks', (route) => route.abort());
    const dialog = await runLine(page, 'c');
    await expect(dialog.getByRole('heading', { name: 'Is Lock on?' })).toBeVisible({ timeout: 90_000 });
    await expect(dialog.getByRole('listitem')).toHaveText([`${MACHINES.a} did not answer.`, `${MACHINES.b} did not answer.`]);
    await picture(page, 'add-unchecked');
    await page.unroute('**/v1/locks');
    await dialog.getByRole('button', { name: 'Check again' }).click();
    const use = dialog.getByRole('button', { name: 'Use passkey', exact: true });
    await expect(use).toBeVisible({ timeout: 60_000 });
    await picture(page, 'add-passkey-first');
    const added = dialog.getByText('Added to your machines');
    await expect(added).toHaveCount(0);
    await use.click();
    await expect(added).toBeVisible({ timeout: 60_000 });
    await allOnline(page);
    await locks('c', 'on');
    expect(await lockId('c')).toBe(await lockId('a'));
  });

  test('asks while a machine is offline, then the new machine joins the lock', async ({ seat }) => {
    test.setTimeout(400_000);
    const me = await seat();
    const isOnline = (m: MachineName, online: boolean) =>
      expect
        .poll(async () => (await machines(me.page)).find((x) => x.alias === MACHINES[m])?.online, { timeout: 60_000 })
        .toBe(online);
    await ask('stop b-engine');
    await isOnline('b', false);
    await turnOn(me);
    await locks('a', 'on');
    await ask('stop a-engine');
    await ask('start b-engine');
    await isOnline('a', false);
    await isOnline('b', true);
    expect(await lockOf('b')).toBe('off');

    const next = await seat();
    await me.device.syncTo(next.device);
    const { page } = next;
    const dialog = await runLine(page, 'c');
    const added = dialog.getByText('Added to your machines');
    const unchecked = dialog.getByRole('heading', { name: 'Is Lock on?' });
    await expect(unchecked.or(added)).toBeVisible({ timeout: 60_000 });
    await expect(added, 'asks first').toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Add without Lock' })).toBeVisible();
    expect(await machines(page), 'the machines of the account').toHaveLength(2);

    await ask('start a-engine');
    await isOnline('a', true);
    await dialog.getByRole('button', { name: 'Check again' }).click();
    await dialog.getByRole('button', { name: 'Use passkey', exact: true }).click({ timeout: 60_000 });
    await expect(added).toBeVisible({ timeout: 60_000 });
    await locks('c', 'on');
    expect(await lockId('c')).toBe(await lockId('a'));
  });
});

// What happens at the same time in two places. The passkey is a prompt that a person answers when they
// like, so each of these holds one open while the other place goes on.
test.describe('two at once', () => {
  test('two tabs of one browser turn Lock on, and later unlock: one lock, on every machine and in both tabs', async ({
    owner,
    seat,
  }) => {
    test.setTimeout(400_000);
    const me = await seat();
    const page = await me.context.newPage();
    await me.device.ready(page);
    await page.goto(`${D}/`);
    await allOnline(page);
    const tabs = [me.page, page];

    const touches = [];
    for (const p of tabs) {
      await openSettings(p, 'Lock');
      await lockSection(p).getByRole('button', { name: 'Turn on Lock' }).click();
      await expect(p.getByRole('dialog', { name: 'Turn on Lock' }).getByRole('list', { name: 'Machines' })).toBeVisible(
        { timeout: 60_000 },
      );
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
      await openSettings(p, 'Lock');
      for (const m of ['a', 'b', 'c'] as const)
        await expect(lockRow(p, m)).toContainText('Locked', { timeout: 60_000 });
    }
    const ids = await Promise.all((['a', 'b', 'c'] as const).map(lockId));
    expect(ids[0]).not.toBe('');
    expect(new Set(ids), 'the lock of each machine').toHaveProperty('size', 1);
    const t = await createTerminal(me.page, await machineId(me.page, 'a'));
    // With Lock or without, a tab learns of a terminal made in another only once a person comes back to it
    // or loads it again, and in this test nobody ever leaves either.
    await page.reload();
    await open(page, t);

    // Signed out, this browser has no pass and no key: each tab makes its own.
    await signOut(me.page);
    await signIn(me.page, owner);
    const unlocks = [];
    for (const p of tabs) {
      await p.goto(`${D}/`);
      await expect(unlockButton(p)).toBeVisible({ timeout: 60_000 });
      const held = await holdTouch(p);
      await unlockButton(p).click();
      await held.asked();
      unlocks.push(held);
    }
    await Promise.all(unlocks.map((x) => x.give()));
    for (const p of tabs) await expect(unlockButton(p)).toHaveCount(0, { timeout: 60_000 });

    const signed = me.device.signed;
    for (const p of tabs) {
      await p.reload();
      await open(p, t);
      await marked(p, t);
      await p.goto(`${D}/`);
    }
    expect(me.device.signed, 'no tab asked again').toBe(signed);
  });
});

test.describe('the code of a machine', () => {
  test("for whoever compares it: the one lem lock status prints there is taken, another machine's is refused, also where the key this browser knows is another", async ({
    seat,
  }) => {
    test.setTimeout(300_000);
    const me = await seat();
    await turnOn(me);
    await openSettings(me.page, 'Lock');
    await verify(me.page, 'b', { wrong: 'a' });
    await expect(lockRow(me.page, 'b')).toContainText('Locked');

    const id = await machineId(me.page, 'a');
    const t = await createTerminal(me.page, id);
    await me.page.goto(`${D}/`);
    // The browser's side of it, for no machine here can be given another key and keep its ID.
    await me.page.evaluate(async (id) => {
      const done = <T>(r: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error ?? new Error('failed'));
        });
      const db = await done(indexedDB.open('lem-lock'));
      const s = db.transaction('machines', 'readwrite').objectStore('machines');
      const key = (await done(s.getAllKeys())).find((k) => Array.isArray(k) && k[1] === id);
      if (key === undefined) throw new Error('the machine is not kept');
      const m = (await done(s.get(key))) as { machineKey: Uint8Array };
      m.machineKey[0] = (m.machineKey[0] ?? 0) ^ 1;
      await done(s.put(m, key));
      db.close();
    }, id);
    const a = door('a');
    await me.page.reload();
    await openFromMachine(me.page, t);
    await expect(workspace(me.page).getByText("This machine's identity doesn't match.").first()).toBeVisible({
      timeout: 60_000,
    });
    await openSettings(me.page, 'Lock');
    await expect(lockRow(me.page, 'a')).toContainText('Machine key changed', { timeout: 60_000 });
    await expect(lockRow(me.page, 'b')).toContainText('Locked');
    await picture(me.page, 'key-changed', { tall: true });
    a.letNobodyIn();
    await verify(me.page, 'a', { wrong: 'b' });
    await expect(lockRow(me.page, 'a')).toContainText('Locked', { timeout: 60_000 });
    await open(me.page, t);
  });
});

test.describe('every passkey lost', () => {
  test('lem lock off opens the machine it is run on and no other; with every machine unlocked, Lock is turned on anew', async ({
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
    await openFromMachine(next.page, unnamed(t));
    await expect(unlockCard(next.page)).toBeVisible({ timeout: 60_000 });
    await a.refused();
    a.letNobodyIn();
    await go(next.page, '/');
    // The way back is offered only once a try has failed.
    const wayBack = unlockCard(next.page).getByRole('button', { name: 'I lost my passkeys' });
    await expect(unlockButton(next.page)).toBeVisible();
    await expect(wayBack).toHaveCount(0);
    await unlockFails(next.page);
    await wayBack.click();
    await expect(next.page.getByTestId('all-lost')).toContainText('lem lock off');
    await picture(next.page, 'all-lost');

    expect((await lockOffAt('a')).code).toBe(0);
    expect(await lockOf('a')).toBe('off');
    await go(next.page, `/machines/${t.machine}`);
    // It gives its names once this browser has heard that it is off, which may be only as it is opened.
    await openButton(next.page, unnamed(t)).or(openButton(next.page, t)).click();
    await expect(tab(next.page, t)).toHaveAttribute('data-status', 'open', { timeout: 45_000 });
    await expect(paneHead(next.page, t).getByRole('button', { name: new RegExp(`^${t.label} on `) })).toBeVisible({
      timeout: 20_000,
    });
    expect(await lockOf('b')).toBe('on');
    expect(await lockOf('c')).toBe('on');
    await go(next.page, '/');
    await unlockFails(next.page);
    await wayBack.click();
    for (const m of ['b', 'c'] as const) expect((await lockOffAt(m)).code).toBe(0);
    await expect(next.page.getByTestId('may-turn-on')).toHaveText('You can turn on Lock again now.', { timeout: 60_000 });
    await picture(next.page, 'all-lost-over');
    await next.page.getByRole('button', { name: 'Back', exact: true }).click();

    await turnOn(next);
    for (const m of ['a', 'b', 'c'] as const) await locks(m, 'on');
    expect((await next.device.passkeys())[0]?.credentialId, 'a new passkey').not.toBe(old?.credentialId);
  });
});
