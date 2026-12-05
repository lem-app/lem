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

// Sharing between Lem users (ADR-0010), from browsers. The flows themselves
// (invite, accept, confirm, view, type, revoke, expiry, the refusals) are
// the protocol suite's (e2e/probe/probe_sharing_test.go) until the
// dashboard has sharing's pages; this spec holds the three-person setup
// they will use (lib/people.ts) to the harness: three people signed in at
// once, sharing on, and the owner's machine the owner's only.

import { test, expect } from '../lib/people.ts';
import { D, asPage, machineId } from '../lib/lem.ts';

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
