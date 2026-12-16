// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
    renderPage(alpha('lem-0.2.0'), 'v0.2.1');
    expect(await screen.findByText('Engine v0.2.0')).toBeTruthy();
    expect(screen.getByText('Update available')).toBeTruthy();
    const region = screen.getByRole('region', { name: 'Engine update' });
    expect(region.textContent).toContain('Update available: Lem Engine v0.2.1');
    expect(region.textContent).toContain(
      'alpha runs Lem Engine v0.2.0. To update it, run this in a terminal on alpha:',
    );
    expect(within(region).getByText('lem update')).toBeTruthy();
    expect(
      within(region)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Copy command']);
    expect(screen.queryByRole('button', { name: /update/i })).toBeNull();
  });

  // Its lem update refuses the releases without tmux (lem-release v3): the install line, to copy.
  it('behind on v0.1.11: the install line, not lem update', async () => {
    renderPage(alpha('lem-0.1.11'), 'v0.2.0');
    expect(await screen.findByText('Engine v0.1.11')).toBeTruthy();
    const region = screen.getByRole('region', { name: 'Engine update' });
    expect(region.textContent).toContain(
      'alpha runs Lem Engine v0.1.11, which lem update cannot update to it.',
    );
    expect(within(region).queryByText('lem update')).toBeNull();
  });

  it('a version that is markup is shown as text', async () => {
    renderPage(alpha('<b>x</b>'), 'v0.1.4');
    expect(await screen.findByText('Engine <b>x</b>')).toBeTruthy();
    expect(document.querySelector('b')).toBeNull();
  });
});
