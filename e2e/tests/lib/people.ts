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

// Three people signed in at once, each in a browser context of their own
// (their own cookie jar, as three people's browsers are): the owner (alice,
// who owns the machines), the grantee (bob) and a stranger (dave). A spec
// about sharing imports `test` from here:
//
//   import { test, expect } from '../lib/people.ts';
//   test('...', async ({ people: { owner, grantee, stranger } }) => { ... });
//
// Each is a Page signed in to Home with an empty workspace; `people.ids`
// are their user IDs (what the sharing API's grantee_id and presence name).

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
    // Signs who in on a page of a context of their own.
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
export { SECURE } from './fixtures.ts';
