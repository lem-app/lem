// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// coturn holds an allocation nobody gives back for 10 minutes, against the 16 its user may have.

import { expect, test } from '../lib/fixtures.ts';
import { HOST_API, RES, hostLog, open, reconnect, signIn, since, tab } from '../lib/rt.ts';

const refuse = async (when: 'on-grant' | 'never') =>
  expect((await fetch(`${HOST_API}/relay?refuse=${when}`, { method: 'POST' })).status).toBe(204);

test.afterEach(() => refuse('never'));

test('a machine that refuses again and again, each time as the relay grants: every allocation is given back', async ({ page }) => {
  await signIn(page);
  await refuse('on-grant');
  const began = Date.now();
  const relay = async (event: 'granted' | 'returned') =>
    since(await hostLog('relay'), began).filter((l) => l.event === event).map((l) => String(l.from)).sort();
  const refused = async (times: number) => {
    await expect.poll(async () => (await relay('granted')).length, { message: 'the relay granted' }).toBe(times);
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'failed');
  };
  await open(page, RES.termA, { expectOpen: false });
  await refused(1);
  for (let i = 2; i <= 4; i++) {
    await reconnect(page, RES.termA);
    await refused(i);
  }
  // Among them: the machine's own of the test before may come back in this one.
  await expect.poll(() => relay('returned'), { timeout: 5_000, message: 'the allocations given back' })
    .toEqual(expect.arrayContaining(await relay('granted')));
});
