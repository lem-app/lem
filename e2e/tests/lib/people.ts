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

// Three people signed in at once, each in their own browser context so their
// cookie jars stay apart. The owner (alice) owns the machines.

import type { BrowserContext, Page } from '@playwright/test';
import { test as base, expect } from './fixtures.ts';
import { me, signIn, type Person } from './lem.ts';
import { hookContext } from './term-hook.ts';

export interface People {
  owner: Page;
  grantee: Page;
  stranger: Page;
  ids: { owner: string; grantee: string; stranger: string };
}

export const test = base.extend<{ people: People }>({
  people: async ({ browser }, use) => {
    const contexts: BrowserContext[] = [];
    const person = async (who: Person): Promise<{ page: Page; id: string }> => {
      const context = await browser.newContext();
      contexts.push(context);
      await hookContext(context);
      const page = await context.newPage();
      await signIn(page, who);
      return { page, id: (await me(page)).user.id };
    };
    try {
      const owner = await person('alice');
      const grantee = await person('bob');
      const stranger = await person('dave');
      await use({
        owner: owner.page,
        grantee: grantee.page,
        stranger: stranger.page,
        ids: { owner: owner.id, grantee: grantee.id, stranger: stranger.id },
      });
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  },
});

export { expect };
