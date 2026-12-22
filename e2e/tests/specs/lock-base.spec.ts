// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What Lock stands on, without its screens: Chromium's passkeys on the dashboard's own origin, under
// the headers the control plane serves, and lem's own commands on a machine.

import { createHash } from 'node:crypto';
import type { Frame, Page } from '@playwright/test';
import { test, expect } from '../lib/fixtures.ts';
import {
  D,
  connectApp,
  contentFrame,
  createTerminal,
  inertDashboardPage,
  log,
  machineId,
  open,
  originOf,
  probeTopLevel,
  resourceFrame,
  signIn,
  tab,
  typeIn,
  uniq,
  unnamed,
} from '../lib/lem.ts';
import { damageLock, lockOf, lockStatus, lockOffAt } from '../lib/lock.ts';
import { Device } from '../lib/passkeys.ts';
import { picture } from '../lib/pictures.ts';
import { hookContext } from '../lib/term-hook.ts';

const RP_ID = new URL(D).hostname;
// Long enough for a loaded runner; a prompt nobody answers must not hold a test to its end.
const PROMPT_MS = 20_000;

/** A passkey as Lock makes one, whose user ID is 32 bytes of `user`; or the name of the refusal. */
const make = (at: Page | Frame, user: number): Promise<string> =>
  at.evaluate(
    async ({ rpId, user, timeout }) => {
      try {
        const c = (await navigator.credentials.create({
          publicKey: {
            rp: { id: rpId, name: 'Lem' },
            user: { id: new Uint8Array(32).fill(user), name: 'Lem', displayName: 'Lem' },
            challenge: crypto.getRandomValues(new Uint8Array(32)),
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
            attestation: 'none',
            timeout,
          },
        })) as PublicKeyCredential;
        return `made ${c.id}`;
      } catch (e) {
        return (e as Error).name;
      }
    },
    { rpId: RP_ID, user, timeout: PROMPT_MS },
  );

interface Answer {
  id: string;
  user: number[];
  origin: string;
  crossOrigin: boolean;
  flags: number;
  challenge: string;
}

/** A touch for a challenge, with any passkey of the dashboard's; or the name of the refusal. */
const touch = (at: Page | Frame): Promise<Answer | string> =>
  at.evaluate(
    async ({ rpId, timeout }) => {
      try {
        const a = (await navigator.credentials.get({
          publicKey: {
            rpId,
            challenge: new Uint8Array(32).fill(7),
            allowCredentials: [],
            userVerification: 'required',
            timeout,
          },
        })) as PublicKeyCredential;
        const r = a.response as AuthenticatorAssertionResponse;
        const client = JSON.parse(new TextDecoder().decode(r.clientDataJSON)) as {
          origin: string;
          crossOrigin?: boolean;
          challenge: string;
        };
        return {
          id: a.id,
          user: [...new Uint8Array(r.userHandle ?? new ArrayBuffer(0))],
          origin: client.origin,
          crossOrigin: client.crossOrigin ?? false,
          flags: new Uint8Array(r.authenticatorData)[32] ?? 0,
          challenge: client.challenge,
        };
      } catch (e) {
        return (e as Error).name;
      }
    },
    { rpId: RP_ID, timeout: PROMPT_MS },
  );

const PRESENT = 0x01;
const VERIFIED = 0x04;
const CAN_SYNC = 0x08;
const user = (n: number) => Array.from({ length: 32 }, () => n);

test('a passkey is made and used on the dashboard: resident, verified, kept for the host it was asked for; a refused touch makes and signs nothing', async ({
  context,
}) => {
  const page = await inertDashboardPage(context);
  const device = await Device.of(context);
  expect(await touch(page), 'a touch with no passkey on the device').toBe('NotAllowedError');

  await device.refuse();
  expect(await make(page, 1), 'a passkey the person refused').toBe('NotAllowedError');
  expect(await device.passkeys()).toEqual([]);

  await device.grant();
  const made = await make(page, 1);
  expect(made).toMatch(/^made /);
  const held = await device.passkeys();
  expect(held).toHaveLength(1);
  expect(held[0]).toMatchObject({
    isResidentCredential: true,
    rpId: 'app.lem.test',
    backupEligibility: true,
    backupState: true,
  });
  expect([...Buffer.from(held[0]?.userHandle ?? '', 'base64')], 'the user ID the authenticator keeps').toEqual(user(1));

  const a = await touch(page);
  expect(a).toMatchObject({
    id: made.slice('made '.length),
    user: user(1),
    origin: D,
    crossOrigin: false,
    challenge: Buffer.alloc(32, 7).toString('base64url'),
  });
  expect((a as Answer).flags & (PRESENT | VERIFIED | CAN_SYNC)).toBe(PRESENT | VERIFIED | CAN_SYNC);

  await device.refuse();
  expect(await touch(page), 'a touch the person refused').toBe('NotAllowedError');
  await expect.poll(() => device.signed, { message: 'touches that signed' }).toBe(1);
});

test("a device's pages share its passkeys, a synced copy signs on a second device, and a dropped one does not", async ({
  context,
  browser,
}) => {
  const page = await inertDashboardPage(context);
  const first = await Device.of(context);
  const early = await inertDashboardPage(context);
  await first.ready(early);
  const id = (await make(page, 2)).slice('made '.length);

  // Open when the passkey was made, opened after, and loaded again.
  await expect
    .poll(async () => ((await touch(early)) as Answer).id, { message: 'a page open before the passkey was made' })
    .toBe(id);
  const late = await inertDashboardPage(context);
  await first.ready(late);
  expect(await touch(late)).toMatchObject({ id, user: user(2) });
  await late.reload();
  expect(await touch(late), 'after a reload').toMatchObject({ id, user: user(2) });

  const other = await browser.newContext();
  try {
    const there = await inertDashboardPage(other);
    const second = await Device.of(other);
    expect(await touch(there), 'before the passkey has synced').toBe('NotAllowedError');
    await first.syncTo(second);
    expect(await touch(there), 'the synced copy').toMatchObject({ id, user: user(2) });
    await second.drop(Buffer.from(id, 'base64url').toString('base64'));
    expect(await touch(there), 'dropped on the second device').toBe('NotAllowedError');
    expect(await touch(page), 'and kept on the first').toMatchObject({ id });
  } finally {
    await other.close();
  }
});

// The attack: an app on a machine is a page of somebody else's code, with the person's passkeys in
// reach of its browser. Framed in the dashboard, or in a tab of its own, it asks for a touch that
// would sign for the dashboard.
test("an app's page cannot ask for the dashboard's passkey, framed or in a tab of its own", async ({
  page,
  context,
}) => {
  await signIn(page);
  const device = await Device.of(context);
  const dash = await inertDashboardPage(context);
  await device.ready(dash);
  expect(await make(dash, 3)).toMatch(/^made /);
  const app = await connectApp(page, await machineId(page, 'a'));
  const framed = await contentFrame(page, app);
  const alone = await probeTopLevel(context, await originOf(page, app));
  await device.ready(alone.page());
  await expect.poll(async () => (await device.passkeys()).length).toBe(1);
  // Framed, the browser lets no page ask at all; in its own tab, not for another host's.
  for (const [where, at, refusal] of [
    ['framed', framed, 'NotAllowedError'],
    ['in a tab of its own', alone, 'SecurityError'],
  ] as const) {
    expect(await touch(at), `an app's page, ${where}, asked for a touch`).toBe(refusal);
    expect(await make(at, 4), `an app's page, ${where}, made a passkey of the dashboard's`).toBe(refusal);
  }
  expect(await touch(dash), 'the control: the same passkey, asked for by the dashboard').toMatchObject({
    user: user(3),
  });
  await expect.poll(() => device.signed, { message: 'touches that signed' }).toBe(1);
});

/** A machine's key as lem prints it for a person to compare, worked out here from the key itself. */
function keyCode(pub: string): string {
  const bits = [...createHash('sha256').update(Buffer.from(pub, 'base64url')).digest()]
    .map((b) => b.toString(2).padStart(8, '0'))
    .join('');
  const letter = (i: number) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(bits.slice(i * 5, i * 5 + 5), 2)] ?? '';
  return [0, 4, 8, 12, 16].map((at) => [0, 1, 2, 3].map((n) => letter(at + n)).join('')).join('-');
}

test('lem lock status says that Lock is off, with the key browsers know the machine by; lem lock off then changes nothing', async ({
  page,
}) => {
  await signIn(page);
  for (const m of ['a', 'b', 'c'] as const) {
    const answered = page.waitForResponse((r) => r.url() === `${D}/v1/connections` && r.status() === 201, {
      timeout: 60_000,
    });
    await createTerminal(page, await machineId(page, m));
    const { host_key } = (await (await answered).json()) as { host_key: { pub: string } };
    const s = await lockStatus(m);
    expect(s.text).toMatch(/^lock: off$/m);
    expect(/^ {2}machine key: +(\S+)$/m.exec(s.text)?.[1], `the key machine ${m} shows`).toBe(keyCode(host_key.pub));
    expect(s.code).toBe(0);
  }
  const before = await lockStatus('a');
  const u = await lockOffAt('a');
  expect(u.text).toContain('Lock is not on for this machine. Nothing changed.');
  expect(u.code).toBe(0);
  expect(await lockStatus('a'), 'after lem lock off where Lock was off already').toEqual(before);
});

// The attack: whoever can damage the file hopes that a machine that cannot read its lock takes it
// for none, and lets in whoever is signed in.
test('a machine whose lock cannot be read lets no browser in, until lem lock off is run there', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  // An attempt that failed half way leaves it damaged, and nothing below would open.
  if ((await lockOf('b')) !== 'off') await lockOffAt('b');
  await signIn(page);
  const t = await createTerminal(page, await machineId(page, 'b'));
  const before = uniq('before');
  await typeIn(page, await resourceFrame(page, t), `echo ${before}\r`, before);

  await damageLock('b');
  expect(await lockOf('b')).toBe('unreadable');
  expect((await lockStatus('b')).code, 'lem lock status of a lock it cannot read').toBe(1);

  const fresh = await browser.newContext();
  await hookContext(fresh);
  try {
    const p = await fresh.newPage();
    await signIn(p);
    const from = log('b-engine.log').length;
    const since = () => log('b-engine.log').slice(from);
    await open(p, unnamed(t), { expectOpen: false });
    await expect
      .poll(since, { timeout: 60_000, message: 'the machine refused the browser' })
      .toMatch(/connection \S+: answer refused: lock: unreadable/);
    await expect(tab(p, t)).not.toHaveAttribute('data-status', /^(open|connecting)$/, { timeout: 60_000 });
    await picture(p, 'machine-unreadable');
    expect(since(), 'the machine let a browser in').not.toMatch(/admission: .*: admitted$/m);

    const u = await lockOffAt('b');
    expect(u.text).toContain('Lock is off for this machine.');
    expect(u.code).toBe(0);
    expect(await lockOf('b')).toBe('off');
    await p.reload();
    await open(p, t);
    await expect((await resourceFrame(p, t)).locator('.lem-test-rows'), 'the same shell').toContainText(before, {
      timeout: 20_000,
    });
  } finally {
    await fresh.close();
  }
});
