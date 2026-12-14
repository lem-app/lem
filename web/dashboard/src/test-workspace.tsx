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

/** What the workspace tests share: the config, the machine and resources
 * they open, and how they open a tab and reach its frame and its fake
 * connection (test-fake-conn.ts). */

import { act } from '@testing-library/react';
import type { AppItem, InventoryItem, MachineSummary, TerminalItem } from '@/api/types';
import { Workspaces, type Tab } from '@/runtime/workspace';
import { machine } from '@/test-utils';
import type { FakeConn } from '@/test-fake-conn';

export const CFG = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: 'u.lem.test',
  originPort: '',
  build: 'b',
};

/** alpha, under a machine ID of the minted form (version 2 keeps only those). */
export const ALPHA = machine('m_01JDX5Q0Z8K3M4N5P6R7S8T9MA', 'alpha');
export const MINTED = ALPHA;
export const term = (id: string, label: string, state: TerminalItem['state'] = 'running'): TerminalItem => ({
  ref: { kind: 'terminal', id },
  label,
  created_at: 0,
  updated_at: 0,
  state,
  attached: 0,
});
export const SHELL = term('trm_1', 'shell');
export const BUILD = term('trm_2', 'build');
export const OLD = term('trm_3', 'old', 'exited');
export const NEXT = term('trm_4', 'next');
export const WEB: AppItem = {
  ref: { kind: 'app', id: 'app_1' },
  label: 'web',
  created_at: 0,
  updated_at: 0,
  upstream: { kind: 'loopback', port: 8080, family: 'v4' },
  published: true,
  reachability: 'reachable',
};

export async function open(ws: Workspaces, item: InventoryItem, m: MachineSummary = ALPHA): Promise<Tab> {
  let id = '';
  await act(async () => {
    id = await ws.open(m.machine_id, m.alias, item);
  });
  const tab = ws.snapshot.tabs.find((t) => t.id === id);
  if (tab === undefined) throw new Error('no tab');
  return tab;
}

export const fake = (tab: Tab | undefined) => tab?.conn as unknown as InstanceType<typeof FakeConn>;
/** The tab's frame element. */
export const el = (t: Tab): HTMLIFrameElement => {
  if (t.host === null) throw new Error('no frame');
  return t.host.el;
};
export const classes = (el: Element) => el.className.split(/\s+/);
