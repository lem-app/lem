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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShareItem } from '@/api/types';
import { share } from '@/test-sharing';
import { tidyEndedAppShares, type GuestTidyDeps } from './guest-origins';
import { readOrigins, recordOrigin, writeOrigins } from './origins';
import { pendingClears } from './signout';

const APP = 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VX';
const CORE = 'g'.repeat(20);
const OWN = { user_id: 'u_guest', core: 'h'.repeat(20) };
const ENTRY = { user_id: 'u_guest', core: CORE };

const ended = share({ resource: APP, role: 'app.user', state: 'revoked', machine_id: 'm_owner' });

function deps(over: Partial<GuestTidyDeps> = {}): GuestTidyDeps {
  return {
    storage: localStorage,
    cpOrigin: 'https://app.lem.test',
    userId: 'u_guest',
    core: vi.fn(async () => CORE),
    clearOrigin: vi.fn(async () => true),
    gate: async (run) => {
      await run();
      return true;
    },
    ...over,
  };
}

beforeEach(() => {
  localStorage.clear();
  recordOrigin(localStorage, OWN);
  recordOrigin(localStorage, ENTRY);
});

describe("an app share that ended: its origin in the guest's browser (ADR-0013 §7.1)", () => {
  it("is cleared as sign-out does, by the guest's own label; the guest's other origins stay", async () => {
    const d = deps();
    await tidyEndedAppShares(d, [ended]);
    expect(d.core).toHaveBeenCalledWith({
      cpOrigin: 'https://app.lem.test',
      userId: 'u_guest',
      machineId: 'm_owner',
      resourceId: APP,
    });
    expect(d.clearOrigin).toHaveBeenCalledWith(ENTRY);
    expect(readOrigins(localStorage)).toEqual([OWN]);
    expect(pendingClears(localStorage)).toEqual([]);
  });

  it('while a tab still frames origins (the gate says no): pending, for a later load; never lost', async () => {
    const d = deps({ gate: async () => false });
    await tidyEndedAppShares(d, [ended]);
    expect(d.clearOrigin).not.toHaveBeenCalled();
    expect(readOrigins(localStorage)).toEqual([OWN]);
    expect(pendingClears(localStorage)).toEqual([ENTRY]);
  });

  it('a clear that fails stays pending', async () => {
    await tidyEndedAppShares(deps({ clearOrigin: vi.fn(async () => false) }), [ended]);
    expect(pendingClears(localStorage)).toEqual([ENTRY]);
  });

  it('nothing moves while another share of the same app is open, or for a terminal, or an active share', async () => {
    const d = deps();
    const again: ShareItem = { ...ended, id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ', state: 'active' };
    await tidyEndedAppShares(d, [ended, again]);
    await tidyEndedAppShares(d, [
      { ...ended, resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW', role: 'terminal.viewer' },
    ]);
    await tidyEndedAppShares(d, [again]);
    expect(d.clearOrigin).not.toHaveBeenCalled();
    expect(readOrigins(localStorage)).toEqual([OWN, ENTRY]);
    expect(pendingClears(localStorage)).toEqual([]);
  });

  it('an origin this browser never framed: nothing to do', async () => {
    writeOrigins(localStorage, [OWN]);
    const d = deps();
    await tidyEndedAppShares(d, [ended]);
    expect(d.clearOrigin).not.toHaveBeenCalled();
    expect(pendingClears(localStorage)).toEqual([]);
  });
});
