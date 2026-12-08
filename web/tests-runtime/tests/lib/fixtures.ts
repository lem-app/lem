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

// The `test` every spec imports: Playwright's, with the terminal hook
// (term-hook.ts) in every context, so a spec reads a terminal frame's
// screen the same way under either of xterm's renderers. A context a spec
// makes itself (browser.newContext) takes it with hookContext.

import { test as base, expect } from '@playwright/test';
import { hookContext } from './term-hook.ts';

export const test = base.extend({
  context: async ({ context }, use) => {
    await hookContext(context);
    await use(context);
  },
});

export { expect };
