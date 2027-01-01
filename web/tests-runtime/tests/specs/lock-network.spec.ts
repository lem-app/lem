// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The machines in the owner's network: switched in Settings, and asked about where one is added or removed. A
// real passkey dialog signs, and the machines are fakes that sign what they hold.

import type { Locator, Page, WebSocketRoute } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { DAY, keep, made, now, passkey, keyIdOf, rosterOf, type Listed, type Made, type Passkey } from '../lib/lock-history.ts';
import { lockMachine, type LockMachine } from '../lib/lock-machine.ts';
import { between, GRANT, keyOf, POSTGRES, SSH } from '../lib/between.ts';
import { b64, enrollingKeys, linkKeys, machineHello, splitToken } from '../lib/machine-link.ts';
import { D, RES, U1, signIn } from '../lib/rt.ts';

test.skip(({ browserName }) => browserName !== 'chromium', 'only Chromium has a passkey device to script');
test.describe.configure({ timeout: 120_000 });

const ALPHA = RES.termA.machine;
const BETA = RES.termB.machine;
const WORDS = /in your network|to your network|from your network|All machines|Keep access|Between your machines/i;

interface World {
  // Whose control version knows the machines in a network.
  knows?: boolean;
  // Machines that the list has under a key they had before.
  rekeyed?: string[];
  steps?: (start: Passkey[]) => Passkey[][];
  // What each machine says of the access to it.
  grants?: (pubOf: (id: string) => Buffer) => Record<string, object[]>;
  links?: (pubOf: (id: string) => Buffer) => Record<string, object[]>;
}

async function world(page: Page, { knows = true, rekeyed = [], steps = () => [], grants = () => ({}), links = () => ({}) }: World = {}): Promise<Made> {
  const machines = new Map<string, LockMachine>([ALPHA, BETA].map((id) => [id, lockMachine(id)]));
  const of = (id: string) => {
    const at = machines.get(id);
    if (at === undefined) throw new Error(`no machine ${id}`);
    return at;
  };
  const start = [passkey('fbfc3007-154e-4ecc-8c0b-6e020557d7bd', now() - 9 * DAY), passkey('fbfc3007-154e-4ecc-8c0b-6e020557d7bd', now() - 8 * DAY)];
  const [by] = start;
  if (by === undefined) throw new Error('no passkey');
  const m = made(start, steps(start));
  const listed: Listed[] = [ALPHA, BETA].map((id) => ({ id, pub: (rekeyed.includes(id) ? lockMachine(`${id} before`) : of(id)).pub }));
  const list = rosterOf(m, by, m.before, 1, listed);
  const held = grants((id) => of(id).pub);
  const isOver = !m.epoch.equals(m.before);
  const head = m.heads.at(-1) ?? '';

  let socket: WebSocketRoute | null = null;
  await page.routeWebSocket(/\/v1\/signaling/, (ws) => {
    ws.connectToServer();
    socket = ws;
  });
  await page.route(`${D}/v1/me`, async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...((await res.json()) as object), lock: true } });
  });
  await page.route(`${D}/v1/machines/*/revoke`, (r) => r.fulfill({ status: 204 }));
  await page.route(`${D}/v1/locks`, async (r) => {
    const q = r.request().postDataJSON() as Record<'machine_id' | 'key' | 'request', string>;
    const at = machines.get(q.machine_id);
    // One that was added has yet to start.
    if (at === undefined) return r.fulfill({ status: 409, json: { type: 'about:blank', title: 'Offline', status: 409, code: 'machine_offline' } });
    await r.fulfill({ status: 202, json: { key: q.key, host_key: { pub: at.pub.toString('base64url'), key_version: 1 } } });
    const said = at.answer(q.machine_id, Buffer.from(q.request, 'base64url'), {
      state: 'on',
      reads: 2,
      lock_id: m.lock,
      head,
      seq: m.heads.length,
      changes: [],
      shares: [],
      ...(knows && {
        ...(isOver ? { roster_seq: 0 } : { roster_seq: 1, roster_head: list.head.toString('base64url') }),
        machine_grants: held[q.machine_id] ?? [],
        links: links((id) => of(id).pub)[q.machine_id] ?? [],
      }),
    });
    const id = '0123456789ABCDEFGHJKMNPQRS';
    socket?.send(JSON.stringify({ v: 1, id, type: 'lock.result', machine_id: q.machine_id, key: q.key, ...said }));
  });

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId,
    credential: {
      credentialId: by.id.toString('base64'),
      isResidentCredential: true,
      rpId: new URL(D).hostname,
      privateKey: (by.key.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64'),
      userHandle: Buffer.from(m.lock, 'base64url').toString('base64'),
      signCount: 0,
    },
  });

  await signIn(page);
  if (knows) await between(page, { [ALPHA]: {}, [BETA]: {} });
  await keep(page, m, null);
  await page.evaluate(
    async ({ account, lockId, pins, head, roster }) => {
      const bytes = (b: number[]) => new Uint8Array(b);
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('lem-lock', 1);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const tx = db.transaction(['machines', 'chains'], 'readwrite');
      for (const { id, pub, sealTo } of pins)
        tx.objectStore('machines').put(
          {
            account, machineId: id, machineKey: bytes(pub), keyVersion: 1, lockKey: bytes(sealTo), state: 'on',
            lockId: bytes(lockId), head: bytes(head), at: Math.floor(Date.now() / 1000) - 60, reads: 2, vouched: true,
          },
          [account, id],
        );
      if (roster !== null)
        tx.objectStore('chains').put(
          { lockId: bytes(lockId), epoch: bytes(roster.epoch), seq: roster.seq, signed: bytes(roster.signed), dropped: [] },
          [account, 'roster'],
        );
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      db.close();
    },
    {
      account: U1,
      lockId: m.chain.lockId,
      pins: [...machines].map(([id, x]) => ({ id, pub: [...x.pub], sealTo: [...x.sealTo] })),
      head: [...Buffer.from(head, 'base64url')],
      roster: knows ? { epoch: [...list.epoch], seq: 1, signed: [...list.signed] } : null,
    },
  );
  return m;
}

const grant = (n: number, grantee: object) => ({
  id: `mgr_01JDX5Q0Z8K3M4N5P6R7S8T9G${n}`,
  resource: `svc_01JDX5Q0Z8K3M4N5P6R7S8T9S${n}`,
  grantee,
  not_after: Date.now() + 80 * DAY * 1000,
  ended: true,
});

const signedKey = (id: string, pub: Buffer) => ({ machine: id, key_version: 1, alg: 'Ed25519', key_id: keyIdOf(pub).toString('base64url') });

const card = (page: Page) => page.getByRole('list', { name: 'In your network' });
const settle = (page: Page) => expect(page.getByRole('list', { name: 'Machines and Lock' }).getByText('Locked')).toHaveCount(2, { timeout: 30_000 });

async function picture(page: Page, name: string, of?: Locator): Promise<void> {
  if (process.env.RT_SCREENS !== '1') return;
  for (const [width, height] of [
    [390, 844],
    [1280, 800],
  ] as const) {
    await page.setViewportSize({ width, height });
    await of?.scrollIntoViewIfNeeded();
    await page.waitForTimeout(400); // wait-ok: screenshots only
    await page.screenshot({ path: `./results/screens/preview/network-${name}-${width}.png` });
  }
}

test('a machine is switched off by one touch, and each that has not confirmed it is named', async ({ page }) => {
  await world(page);
  await page.goto(`${D}/settings/lock`);
  await settle(page);
  const beta = card(page).getByRole('switch', { name: 'beta' });
  await expect(beta).toBeChecked();
  await picture(page, 'settings', beta);
  await beta.click();
  const touch = page.getByRole('button', { name: 'Use passkey' });
  await expect(touch).toBeVisible();
  await picture(page, 'settings-switched', touch);
  await expect(touch).not.toHaveAttribute('aria-disabled', 'true');
  await touch.click();
  await expect(card(page).getByText('Waiting for a change')).toHaveCount(2, { timeout: 30_000 });
  await expect(beta).not.toBeChecked();
  await picture(page, 'settings-waiting', beta);
  await page.reload();
  await expect(card(page).getByRole('switch', { name: 'beta' })).not.toBeChecked({ timeout: 30_000 });
});

test('a machine whose key changed since it was listed says what to do', async ({ page }) => {
  await world(page, { rekeyed: [BETA] });
  let answer = () => {};
  const answered = new Promise<void>((done) => (answer = done));
  await page.route(`${D}/v1/locks`, async (r) => {
    await answered;
    await r.fallback();
  });
  await page.goto(`${D}/settings/lock`);
  const changed = card(page).getByRole('listitem').filter({ hasText: 'Machine key changed.' });
  await expect(changed).toHaveText('betaMachine key changed. Verify it, then switch it off and on.');
  // It answers with the key that was verified in this browser.
  answer();
  await expect(changed).toHaveText('betaMachine key changed. Switch it off and on.');
  await picture(page, 'settings-changed', changed);
});

test('a machine that is removed leaves the account, then the network by a touch', async ({ page }) => {
  await world(page, {
    grants: (pubOf) => ({
      [ALPHA]: [grant(1, { kind: 'machine', machine: BETA, key_version: 1, alg: 'Ed25519', key_id: keyIdOf(pubOf(BETA)).toString('base64url') })],
    }),
  });
  await page.goto(`${D}/settings/lock`);
  await settle(page);
  await page.goto(`${D}/machines/${BETA}`);
  // An operation at alpha starts with its secret.
  const takesAway = page.waitForRequest((r) => r.url() === `${D}/v1/secrets` && r.postDataJSON().machine_id === ALPHA);
  await page.getByRole('button', { name: 'Remove machine' }).click();
  await page.getByRole('alertdialog', { name: 'Remove beta?' }).getByRole('button', { name: 'Remove' }).click();
  const asks = page.getByRole('alertdialog', { name: 'Remove from your network too?' });
  await expect(asks).toBeVisible();
  await takesAway;
  await picture(page, 'remove');
  await expect(asks.getByRole('button', { name: 'Use passkey' })).not.toHaveAttribute('aria-disabled', 'true');
  await asks.getByRole('button', { name: 'Use passkey' }).click();
  const done = page.getByRole('dialog', { name: 'Not everywhere yet' });
  await expect(done.getByRole('list', { name: 'Waiting for a change' })).toHaveText('alpha', { timeout: 30_000 });
  await picture(page, 'removed');
});

test('a machine that is added joins by a touch in the same flow, which says what is open to all', async ({ page }) => {
  await world(page, { grants: () => ({ [BETA]: [{ ...grant(1, { kind: 'network' }), ended: undefined }] }) });
  await page.goto(`${D}/settings/lock`);
  await settle(page);
  await page.goto(`${D}/machines`);
  await page.getByRole('button', { name: 'Add machine' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Add machine' });
  const line = (await dialog.locator('code', { hasText: 'lem1_' }).textContent()) ?? '';
  const { rid, secret } = splitToken(line.slice(line.lastIndexOf('lem1_') + 5));
  const hello = await machineHello(await linkKeys(rid, secret, false), rid, enrollingKeys(), 'build-box');
  const planted = await fetch(`${D}/__rt/links/hello`, { method: 'POST', body: JSON.stringify({ rid: b64(rid), shown: false, ...hello }) });
  expect(planted.status).toBe(204);
  await page.getByRole('dialog', { name: 'Add this machine?' }).getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByText('Add it to your network?')).toBeVisible({ timeout: 60_000 });
  await expect(dialog.getByRole('list', { name: 'Open to all machines' })).toHaveText('Service (S8T9S1) on beta');
  await picture(page, 'add');
  const touch = dialog.getByRole('button', { name: 'Use passkey' });
  await expect(touch).not.toHaveAttribute('aria-disabled', 'true');
  await touch.click();
  await expect(dialog.getByText('In your network')).toBeVisible({ timeout: 30_000 });
  await picture(page, 'added');
});

test('after a passkey is removed, what the network and its access were is there to keep', async ({ page }) => {
  const reached = [
    { ...grant(2, {}), label: 'beta/grafana', listen: { port: 8080, kind: 'http' } },
    { ...grant(3, {}), label: 'beta/postgres', listen: { port: 15432, kind: 'tcp' } },
  ].map(({ grantee: _, ...rest }) => rest);
  // Sealed, as the machine lists them.
  let links: { name: string }[] = [];
  await world(page, {
    steps: ([first]) => (first === undefined ? [] : [[first]]),
    grants: (pubOf) => ({
      [BETA]: [grant(1, { kind: 'network' }), ...reached.map(({ id, resource, not_after, ended }) => ({ id, resource, not_after, ended, grantee: { kind: 'machine', ...signedKey(ALPHA, pubOf(ALPHA)) } }))],
    }),
    links: (pubOf) => ({
      [ALPHA]: reached.map(({ label: _, ...rest }, i) => ({ ...rest, host: signedKey(BETA, pubOf(BETA)), name: links[i]?.name ?? '' })),
    }),
  });
  const host = await keyOf(page, BETA);
  const services = reached.map(({ resource, label, listen }) => ({ id: resource, label: label.split('/')[1] ?? '', port: listen.port }));
  await between(page, { [ALPHA]: { links: reached.map(({ ended: _, ...l }) => ({ ...l, host })) }, [BETA]: { services } });
  const listed = await page.request.get(`${D}/v1/machines/${ALPHA}/resources`, { headers: { 'Lem-User': U1 } });
  links = ((await listed.json()) as { links: { name: string }[] }).links;
  await page.goto(`${D}/settings/lock`);
  await settle(page);
  await page.getByRole('region', { name: 'Unlock your machines' }).getByRole('button', { name: 'Use passkey' }).click();
  const keeps = page.getByRole('button', { name: 'Keep access' });
  await expect(keeps).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('checkbox')).toHaveCount(5);
  for (const box of await page.getByRole('checkbox').all()) await expect(box).toBeChecked();
  await expect(page.getByTestId('keep-access')).toContainText('http://grafana.beta.localhost:8080');
  await expect(page.getByTestId('keep-access')).toContainText('127.0.0.1:15432');
  await picture(page, 'keep', keeps);
});

test('with Lock on, access is what the machine signed and not what the control plane lists', async ({ page }) => {
  const not_after = Date.now() + 80 * DAY * 1000;
  const services = [
    { id: POSTGRES, label: 'postgres', port: 5432 },
    { id: SSH, label: 'ssh', port: 22 },
  ];
  const given = { id: GRANT, resource: POSTGRES, not_after };
  // Sealed, as the machine lists it.
  let name = '';
  await world(page, {
    grants: (pubOf) => ({ [ALPHA]: [{ ...given, grantee: { kind: 'machine', ...signedKey(BETA, pubOf(BETA)) } }] }),
    links: (pubOf) => ({ [BETA]: [{ ...given, host: signedKey(ALPHA, pubOf(ALPHA)), name }] }),
  });
  await between(page, {
    [ALPHA]: { services, grants: [{ ...given, grantee: { kind: 'machine', ...(await keyOf(page, BETA)) } }, { id: 'mgr_01JDX5Q0Z8K3M4N5P6R7S8T9W2', resource: SSH, grantee: { kind: 'network' }, not_after }] },
    [BETA]: { held: true, links: [{ ...given, host: await keyOf(page, ALPHA), label: 'alpha/postgres' }] },
  });
  const listed = await page.request.get(`${D}/v1/machines/${BETA}/resources`, { headers: { 'Lem-User': U1 } });
  name = ((await listed.json()) as { links: { name: string }[] }).links[0]?.name ?? '';
  const said = page.getByRole('list', { name: 'Services' });
  await page.goto(`${D}/settings/lock`);
  await settle(page);
  await page.goto(`${D}/machines/${ALPHA}`);
  await expect(said.getByRole('listitem').filter({ hasText: 'ssh' })).toContainText('No machine', { timeout: 30_000 });
  await picture(page, 'services', said);
  await page.getByRole('button', { name: 'Access: ssh' }).click();
  const access = page.getByRole('dialog', { name: 'ssh' });
  await expect(access.getByRole('switch', { name: 'All machines' })).not.toBeChecked();
  await access.getByRole('switch', { name: 'All machines' }).click();
  await expect(access.getByRole('button', { name: 'Give access' })).not.toHaveAttribute('aria-disabled', 'true');
  await picture(page, 'access');
  await page.goto(`${D}/machines/${BETA}`);
  await expect(page.getByRole('list', { name: 'From other machines' })).toContainText('postgres on alpha', { timeout: 30_000 });
  await picture(page, 'from-others', page.getByRole('list', { name: 'From other machines' }));
  const copied = page.getByRole('region', { name: 'beta: an older copy' });
  await expect(copied).toBeVisible();
  await picture(page, 'older-copy', copied);
  await copied.getByRole('button', { name: 'It was me' }).click();
  await expect(copied).toHaveCount(0);
});

test('nobody hears of a network while the machines keep no list', async ({ page }) => {
  await world(page, { knows: false });
  for (const path of ['/settings/lock', '/machines', `/machines/${BETA}`]) {
    await page.goto(`${D}${path}`);
    if (path === '/settings/lock') await settle(page);
    await expect(page.getByText('beta').first()).toBeVisible();
    await expect(page.getByText(WORDS)).toHaveCount(0);
  }
  await page.getByRole('button', { name: 'Remove machine' }).click();
  await page.getByRole('alertdialog', { name: 'Remove beta?' }).getByRole('button', { name: 'Remove' }).click();
  await expect(page).toHaveURL(`${D}/machines`);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
});
