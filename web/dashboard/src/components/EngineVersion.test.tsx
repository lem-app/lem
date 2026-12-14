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

/** A machine's engine version, "Update available", the instruction on the
 * machine's page. Display only. */

import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MachineSummary, MeResponse } from '@/api/types';
import type { Lem } from '@/app-context';
import { MachineView } from '@/components/MachineView';
import { list, machine, renderSignedIn, terminal } from '@/test-utils';

const SHELL = terminal('t_1', 'shell');
const INSTALL = 'curl -fsSL https://lem.gg/install.sh | sh';

function session(latest: string | undefined): MeResponse {
  const me: MeResponse = {
    user: { id: 'u_1', issuer: 'https://id.example', name: 'Ada' },
    tenant: { id: 't_1', name: 'Personal' },
    step_up_fresh: true,
    cp_origin: 'https://app.lem.test',
    notices: [],
  };
  if (latest !== undefined) me.latest_engine_version = latest;
  return me;
}

function alpha(engine: string | undefined, over: Partial<MachineSummary> = {}): MachineSummary {
  return machine('m_1', 'alpha', engine === undefined ? over : { engine_version: engine, ...over });
}

function renderPage(m: MachineSummary, latest: string | undefined, installCommand: string | null = INSTALL) {
  return renderSignedIn(<MachineView machineId="m_1" />, {
    api: { machines: async () => ({ machines: [m] }), resources: async (id: string) => list(id, [SHELL]) },
    lem: { session: session(latest), cfg: { installCommand } as Lem['cfg'] },
  });
}

beforeEach(() => history.replaceState(null, '', '/machines/m_1'));
afterEach(cleanup);

describe("the machine page: its engine's version", () => {
  it('behind: the badge, the target version and lem update to copy; no button that updates', async () => {
    renderPage(alpha('lem-0.1.4'), 'v0.1.5');
    expect(await screen.findByText('Engine v0.1.4')).toBeTruthy();
    expect(screen.getByText('Update available')).toBeTruthy();
    const region = screen.getByRole('region', { name: 'Engine update' });
    expect(region.textContent).toContain('Update available: Lem Engine v0.1.5');
    expect(region.textContent).toContain(
      'alpha runs Lem Engine v0.1.4. To update it, run this in a terminal on alpha:',
    );
    expect(within(region).getByText('lem update')).toBeTruthy();
    // The only control is Copy.
    expect(
      within(region)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Copy command']);
    expect(screen.queryByRole('button', { name: /update/i })).toBeNull();
  });

  it('a version that is markup is shown as text', async () => {
    renderPage(alpha('<b>x</b>'), 'v0.1.4');
    expect(await screen.findByText('Engine <b>x</b>')).toBeTruthy();
    expect(document.querySelector('b')).toBeNull();
  });
});
