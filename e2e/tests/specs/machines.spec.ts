// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// One of the owner's machines reaches a service of another, from the page to the program that asks: real engines and
// a real control plane at the version that has it, which the deployment under test offers to nobody. They run beside
// the browser, in the probe's binary (e2e/probe/machines_browser_test.go).

import { spawn, type ChildProcess } from 'node:child_process';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { createInterface } from 'node:readline';
import { chromium, type Browser, type Page } from '@playwright/test';
import { expect, test as base } from '../lib/fixtures.ts';
import { accountMenu, D } from '../lib/lem.ts';

interface Rig {
  laptop: string;
  devbox: string;
  /** What `lem connect postgres devbox` gives back at laptop. */
  connects: () => Promise<{ out: string; error?: string }>;
  /** A browser of the owner's, signed in. */
  seat: () => Promise<Page>;
}

async function machines(use: (rig: Rig) => Promise<void>): Promise<void> {
  const child: ChildProcess = spawn('/usr/local/bin/probe.test', ['-test.v', '-test.timeout=10m', '-test.run=^TestMachinesForABrowser$'], {
    env: { ...process.env, HOME: '/tmp', LEM_PROBE_DASHBOARD: '/usr/share/lem-control/dashboard', LEM_PROBE_RUNTIME: '/usr/share/lem-control/runtime' },
    stdio: ['pipe', 'pipe', 'pipe'],
    // An engine refuses to run as root, as the browsers' container does.
    uid: 10001,
    gid: 10001,
  });
  child.stderr?.on('data', (b: Buffer) => process.stdout.write(b));
  const said: string[] = [];
  const waiting: ((line: string) => void)[] = [];
  createInterface({ input: child.stdout! }).on('line', (line) => {
    const at = line.indexOf('machines: {');
    if (at < 0) return console.log(line);
    const json = line.slice(at + 'machines: '.length);
    const next = waiting.shift();
    if (next !== undefined) next(json);
    else said.push(json);
  });
  const ended = new Promise<number | null>((done) => child.once('exit', done));
  const answer = async <T>(): Promise<T> => {
    const over = ended.then((code) => {
      throw new Error(`the machines ended: ${code}`);
    });
    return JSON.parse(await Promise.race([said.shift() ?? new Promise<string>((done) => waiting.push(done)), over])) as T;
  };
  let browser: Browser | undefined;
  try {
    const { front, laptop, devbox } = await answer<{ front: string; laptop: string; devbox: string }>();
    const own = await chromium.launch({ args: [`--host-resolver-rules=MAP app.lem.test:443 ${front}`] });
    browser = own;
    await use({
      laptop,
      devbox,
      connects: () => {
        child.stdin?.write('postgres devbox\n');
        return answer();
      },
      seat: async () => {
        const page = await (await own.newContext({ ignoreHTTPSErrors: true })).newPage();
        await page.goto(`${D}/auth/login?issuer=idp&return_to=%2F`);
        await page.locator('button[data-sub="alice-sub"]').click();
        await expect(accountMenu(page)).toBeVisible();
        return page;
      },
    });
  } finally {
    await browser?.close();
    child.stdin?.end();
    await ended;
  }
}

const test = base.extend<{ rig: Rig; postgres: number }>({
  rig: async ({}, use) => machines(use),
  // What devbox serves: it says back what it is told.
  postgres: async ({}, use) => {
    const server: Server = createServer({ allowHalfOpen: true }, (c) => c.pipe(c));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    await use((server.address() as AddressInfo).port);
    server.close();
  },
});

/** What a program on laptop hears at a port there, or nothing where nobody listens. */
const hears = (port: number): Promise<string> =>
  new Promise((done) => {
    let all = '';
    const c = connect(port, '127.0.0.1', () => c.end('select 2'));
    c.on('data', (b) => (all += b.toString()));
    c.on('error', () => done(all));
    c.on('close', () => done(all));
  });

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((done) => s.listen(0, '127.0.0.1', done));
  const { port } = s.address() as AddressInfo;
  await new Promise((done) => s.close(done));
  return port;
}

test('a service is given to a machine, reached there by its command and a port, and taken away from another browser', async ({ rig, postgres }) => {
  test.setTimeout(240_000);
  const page = await rig.seat();
  const at = (p: Page, machine: string) => p.goto(`${D}/machines/${machine}`);
  const services = (p: Page) => p.getByRole('list', { name: 'Services' });
  const access = (p: Page) => p.getByRole('dialog', { name: 'postgres' });
  const row = page.getByRole('list', { name: 'From other machines' }).getByRole('listitem');

  // A page reads what a machine lists when it is opened, focused or told to.
  const lists = (state: string) =>
    expect(async () => {
      await page.getByRole('button', { name: 'Refresh' }).click();
      await expect(row).toContainText(state, { timeout: 2_000 });
    }).toPass({ timeout: 60_000 });

  await at(page, rig.devbox);
  await page.getByRole('button', { name: 'Add service' }).click();
  const add = page.getByRole('dialog', { name: 'Add service' });
  await add.getByLabel('Port').fill(String(postgres));
  await add.getByLabel('Name').fill('postgres');
  await add.getByRole('button', { name: 'Add service' }).click();
  // The program is the browser's user's, and the engine another's.
  await expect(add).toContainText(`Port ${postgres} on devbox is served by another user, UID 0 (root).`);
  await add.getByRole('button', { name: 'Add anyway' }).click();
  await expect(services(page)).toContainText('No machine');
  expect((await rig.connects()).error, 'before it was given').toBeTruthy();
  await page.getByRole('button', { name: 'Access: postgres' }).click();
  await access(page).getByRole('switch', { name: 'laptop' }).click();
  await access(page).getByRole('button', { name: 'Give access' }).click();
  await expect(services(page)).toContainText('1 machine');

  await at(page, rig.laptop);
  await expect(row).toContainText('postgres on devbox');
  await expect(row).toContainText('lem connect postgres devbox');
  await expect(row).toContainText('idle');
  await expect.poll(async () => (await rig.connects()).out, { timeout: 60_000 }).toBe('select 1');
  await lists('connected');

  const port = row.getByRole('switch', { name: 'Local port: postgres on devbox' });
  const ask = page.getByRole('dialog', { name: 'Local port' });
  await port.click();
  // Both machines are this one, so what is offered is taken by the service itself.
  await expect(ask.getByLabel('Port')).toHaveValue(String(postgres));
  await ask.getByRole('button', { name: 'Turn on' }).click();
  await lists('port in use');
  await port.click();
  await expect(row).not.toContainText('127.0.0.1');
  const free = await freePort();
  await port.click();
  await ask.getByLabel('Port').fill(String(free));
  await ask.getByRole('button', { name: 'Turn on' }).click();
  await expect(row).toContainText(`127.0.0.1:${free}`);
  await expect.poll(() => hears(free)).toBe('select 2');

  const other = await rig.seat();
  await at(other, rig.devbox);
  await other.getByRole('button', { name: 'Access: postgres' }).click();
  await access(other).getByRole('switch', { name: 'laptop' }).click();
  await access(other).getByRole('button', { name: 'Save' }).click();
  await expect(services(other)).toContainText('No machine');
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(row).toHaveCount(0, { timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  await expect.poll(() => hears(free)).toBe('');
  expect((await rig.connects()).error, 'after it was taken away').toBeTruthy();
});
