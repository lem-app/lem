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

// The `test` every spec imports. Two automatic behaviours:
//
// - A test listed in e2e/known-failing.txt is marked expected-to-fail, so
//   Playwright fails the run if it passes. The ratchet reporter adds the
//   message and the checks Playwright cannot make (see ratchet-reporter.ts).
// - Every browser context gets the peer-connection hook (browser.ts).

import { test as base, expect } from '@playwright/test';
import { installPeerHook } from './browser.ts';
import { loadKnownFailing, testKey } from './ratchet.ts';

const known = loadKnownFailing();

export const test = base.extend<{ ratchet: void }>({
  ratchet: [
    async ({}, use, testInfo) => {
      const entry = known.get(testKey(testInfo.project.name, testInfo.titlePath.slice(1)));
      if (entry !== undefined) {
        testInfo.annotations.push({ type: 'known-failing', description: `ADR-0001 ${entry.defect}` });
        testInfo.fail();
      }
      await use();
    },
    { auto: true },
  ],
  context: async ({ context }, use) => {
    await installPeerHook(context);
    await use(context);
  },
});

export { expect };
export { SECURE } from './ratchet.ts';
