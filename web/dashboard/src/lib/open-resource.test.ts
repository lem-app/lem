// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, describe, expect, it } from 'vitest';
import type { InventoryItem } from '@/api/types';
import { WorkspaceFull } from '@/runtime/workspace';
import { openInWorkspace } from './open-resource';

const machine = { machine_id: 'm_1', alias: 'alpha' };
const item = {} as InventoryItem;

function later(): { open: () => Promise<string>; land: () => void; refuse: () => void } {
  let ok: (id: string) => void = () => {};
  let no: (e: unknown) => void = () => {};
  const p = new Promise<string>((res, rej) => {
    ok = res;
    no = rej;
  });
  return { open: () => p, land: () => ok('t_1'), refuse: () => no(new WorkspaceFull()) };
}

afterEach(() => history.replaceState(null, '', '/'));

describe('openInWorkspace', () => {
  it('shows the workspace once the open lands', async () => {
    history.replaceState(null, '', '/machines/m_1');
    const w = later();
    const done = openInWorkspace(w, machine, item);
    w.land();
    await done;
    expect(location.pathname).toBe('/workspace');
  });

  for (const how of ['lands', 'is refused'] as const)
    it(`leaves the user where they went meanwhile when the open ${how}`, async () => {
      history.replaceState(null, '', '/machines/m_1');
      const w = later();
      const done = openInWorkspace(w, machine, item);
      history.pushState(null, '', '/apps');
      if (how === 'lands') w.land();
      else w.refuse();
      await done;
      expect(location.pathname).toBe('/apps');
    });
});
