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

// A test listed in e2e/known-failing.txt is marked expected-to-fail, so the
// run fails once it starts passing.

import { test as base, expect } from '@playwright/test';
import { loadKnownFailing, testKey } from './ratchet.ts';
import { hookContext } from './term-hook.ts';

const known = loadKnownFailing();

export const test = base.extend<{ ratchet: void }>({
  ratchet: [
    async ({}, use, testInfo) => {
      const entry = known.get(testKey(testInfo.project.name, testInfo.titlePath.slice(1)));
      if (entry !== undefined) {
        testInfo.annotations.push({ type: 'known-failing', description: entry.defect });
        testInfo.fail();
      }
      await use();
    },
    { auto: true },
  ],
  // Lets specs read a terminal's screen the same way under either xterm renderer.
  context: async ({ context }, use) => {
    await hookContext(context);
    await use(context);
  },
  page: async ({ page }, use) => {
    page.on('pageerror', (e) => console.log(`[pageerror] ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') console.log(`[console error] ${m.location().url}: ${m.text()}`);
    });
    await use(page);
  },
});

export { expect };
