// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Machine a enrols interactively (the harness types its yes), b and c
// unattended (c behind its NAT). Then each is linked to alice's one browser of
// the run (lib/device.ts) through the Link this machine dialog: a by the bare
// line the dialog shows, as a person pastes it, b and c by lem approve
// --expect-key. Every later spec uses them, with the pins this writes.

import { appendFileSync, closeSync, constants, openSync, writeSync } from 'node:fs';
import { test, expect } from '../lib/fixtures.ts';
import { knownUsers, pinsOf, savePins, seedOf } from '../lib/device.ts';
import { D, ENROLL_SESSION, MACHINES, ask, log, machineId, machines, signIn, type MachineName } from '../lib/lem.ts';

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function enrollCode(m: MachineName): { code: string; fingerprint: string; host: string } {
  const s = log(`${m}-enroll.log`);
  const code = /and type this code:\s+([BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4})/.exec(s)?.[1];
  const fingerprint = /This machine's key fingerprint: ([A-Z2-7]{4}(?:-[A-Z2-7]{4}){4})/.exec(s)?.[1];
  const host = log(`${m}-hostname`).replace('machine hostname:', '').trim();
  if (!code || !fingerprint || !host) throw new Error(`machine ${m}: no code yet\n${s}`);
  return { code, fingerprint, host };
}

test('the machines enrol: approved on the dashboard showing name and key fingerprint, then online', async ({ page }) => {
  await signIn(page);
  for (const m of ['a', 'b', 'c'] as const) {
    const { code, fingerprint, host } = enrollCode(m);
    await page.goto(`${D}/enroll`);
    await page.getByLabel('Code').fill(code);
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('Machine name')).toBeVisible();
    await expect(page.locator('dd').first()).toHaveText(host);
    await expect(page.getByTestId('key-fingerprint')).toHaveText(fingerprint);
    await expect(page.getByTestId('approver')).toContainText('alice@lem.test');
    await page.getByLabel('Name it').fill(MACHINES[m]);
    await page.getByRole('button', { name: 'Approve' }).click();
    if (m === 'a') {
      await expect(page.getByText("Last step: type yes in the machine's terminal.")).toBeVisible();
      await expect(page.getByText(`Waiting for ${MACHINES[m]} to join`)).toBeVisible();
    } else {
      await expect(page.getByText(`${MACHINES[m]} has joined and is online.`)).toBeVisible({ timeout: 120_000 });
      await expect(page.getByRole('button', { name: 'Open machine' })).toBeVisible();
    }
  }
  await expect.poll(() => log('a-enroll.log'), { timeout: 60_000 }).toMatch(/Approved by an account of https:\/\/idp\.lem\.test[\s\S]*alice@lem\.test \(verified\)[\s\S]*Type yes/);
  // O_WRONLY without O_CREAT: the kernel refuses to create-open a FIFO
  // another user owns in a sticky directory (fs.protected_fifos).
  const fd = openSync('/logs/a-enroll.answer', constants.O_WRONLY);
  writeSync(fd, 'yes\n');
  closeSync(fd);
  for (const m of ['b', 'c'] as const) {
    await expect.poll(() => log(`${m}-enroll.log`), { timeout: 60_000 }).toContain('Enrolled as machine');
    expect(log(`${m}-enroll.log`), `machine ${m} prompts nobody`).not.toContain('Type yes');
  }
  await expect
    .poll(async () => (await machines(page)).filter((x) => x.online && x.status === 'active').map((x) => x.alias).sort(), { timeout: 120_000 })
    .toEqual([MACHINES.a, MACHINES.b, MACHINES.c]);
  await page.goto(D);
  const list = page.getByRole('list', { name: 'Machines' });
  for (const m of [MACHINES.a, MACHINES.b, MACHINES.c]) await expect(list.getByRole('listitem').filter({ hasText: m })).toContainText('online');

  const alice = seedOf('alice');
  const me = knownUsers().alice;
  expect(me, 'the sign-in learnt alice\'s user id').toBeTruthy();
  for (const m of ['a', 'b', 'c'] as const) {
    await page.goto(`${D}/machines/${await machineId(page, m)}`);
    await page.getByRole('button', { name: 'Link this machine' }).click();
    const dialog = page.getByRole('dialog', { name: 'Link this machine' });
    const line = dialog.getByText(/^lem approve lem1_/);
    await expect(line).toBeVisible();
    const token = /lem1_[A-Za-z0-9_-]+/.exec((await line.textContent()) ?? '')?.[0] ?? '';
    await expect(dialog.getByTestId('this-browser')).toContainText(alice.fingerprint);
    const host = log(`${m}-hostname`).replace('machine hostname:', '').trim();
    if (m === 'a') {
      // The bare line, as a person pastes it: it asks nothing and names the browser it let in.
      const shown = /^This browser: (.+) · ([A-Z2-7]{4}(?:-[A-Z2-7]{4})+)\s*$/.exec((await dialog.getByTestId('this-browser').textContent()) ?? '');
      const [name, fp] = [shown?.[1] ?? '', shown?.[2] ?? ''];
      expect(fp, 'the dialog shows the run\'s browser').toBe(alice.fingerprint);
      await ask(`approve a ${token}`, 180_000);
      await expect(dialog.getByRole('status').filter({ hasText: 'Machine:' })).toContainText(`Machine: ${host}`);
      const out = log('a-approve.log');
      expect(out, 'lem approve names the browser before it lets it in').toMatch(
        new RegExp(`This browser can open this machine's terminals and apps now:[\\s\\S]*${esc(name)}[\\s\\S]*${fp}`),
      );
      expect(out).toContain(`Approved ${name} (${fp}). It can open this machine now.`);
    } else {
      await ask(`approve ${m} ${alice.dk} ${token}`, 180_000);
      await expect(dialog.getByRole('status').filter({ hasText: 'Machine:' })).toContainText(`Machine: ${host}`);
      expect(log(`${m}-approve.log`)).toContain('It can open this machine now.');
    }
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Link this machine' })).toHaveCount(0);
  }
  const pins = (await pinsOf(page)).filter((p) => p.user === me);
  expect(pins.map((p) => p.hostname).sort()).toEqual([MACHINES.a, MACHINES.b, MACHINES.c]);
  savePins(pins);
  await page.goto(D);
  appendFileSync('/logs/enrolled', `${Date.now()}\n`);
  // This session approves again in the revoke phase, by then past the
  // 10-minute re-authentication window.
  await page.context().storageState({ path: ENROLL_SESSION });
});
