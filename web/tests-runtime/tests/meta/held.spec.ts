// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Plants for meta/held.test.mjs. Run only by meta/held.config.ts, never by the suite.

import { test, expect } from '@playwright/test';

const fails = (name: string) => (process.env.HELD_FAIL ?? '').split(',').includes(name);

test('steady', async () => {
  expect(fails('steady')).toBe(false);
});

test('shaky', async () => {
  test.skip(process.env.HELD_SKIP === '1');
  if (process.env.HELD_DIES === '1') process.kill(process.ppid, 'SIGKILL');
  expect(fails('shaky'), 'the shaky plant fails').toBe(false);
});

test('flake', async ({}, info) => {
  expect(fails('flake') && info.retry === 0).toBe(false);
});

test.describe('the cover', { tag: '@security' }, () => {
  test('guard', async () => {});
});
