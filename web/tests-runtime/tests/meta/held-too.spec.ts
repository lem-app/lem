// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A plant for meta/held.test.mjs: a title of held.spec.ts in another file.

import { test, expect } from '@playwright/test';

test('shaky', async () => {
  expect((process.env.HELD_FAIL ?? '').split(',').includes('shaky-too')).toBe(false);
});
