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
 * machine's page and the touch-scrollback hint in a terminal's dialog
 * (ADR-0005 implementation notes, T). Display only. */

import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MachineSummary, MeResponse, ResourceRef } from '@/api/types';
import type { Lem } from '@/app-context';
import { MachineList } from '@/components/MachineList';
import { MachineView } from '@/components/MachineView';
import { app, list, machine, OpenDialog, renderSignedIn, terminal } from '@/test-utils';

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
  it('current: the version, no badge and no instruction', async () => {
    renderPage(alpha('lem-0.1.4'), 'v0.1.4');
    expect(await screen.findByText('Engine v0.1.4')).toBeTruthy();
    expect(screen.queryByText('Update available')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Engine update' })).toBeNull();
  });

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

  it('before v0.1.4: the installer to copy, never lem update (a v0.1.3 lem update refuses v0.1.4)', async () => {
    renderPage(alpha('lem-0.1.3'), 'v0.1.4');
    const region = await screen.findByRole('region', { name: 'Engine update' });
    expect(region.textContent).toContain('Update available: Lem Engine v0.1.4');
    expect(region.textContent).toContain(
      'alpha runs Lem Engine v0.1.3, which lem update cannot update to it. Run the Lem installer again instead, in a terminal on alpha:',
    );
    expect(within(region).getByText(INSTALL)).toBeTruthy();
    expect(within(region).queryByText('lem update')).toBeNull();
    expect(
      within(region)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Copy command']);
  });

  it('before v0.1.4 with no install line configured: the installer, in words', async () => {
    renderPage(alpha('lem-0.1.3'), 'v0.1.4', null);
    const region = await screen.findByRole('region', { name: 'Engine update' });
    expect(region.textContent).toContain(
      'Run the Lem installer again instead, on alpha, as when it was installed.',
    );
    expect(within(region).queryByRole('button')).toBeNull();
  });

  it('offline and behind: still says so (the owner runs it once the machine is back)', async () => {
    // A v0.1.3 machine once the control plane is on v0.1.4: offline for
    // good, its last version kept. Its page still loads, with the installer.
    renderPage(alpha('lem-0.1.3', { online: false }), 'v0.1.4');
    const region = await screen.findByRole('region', { name: 'Engine update' });
    expect(within(region).getByText(INSTALL)).toBeTruthy();
    expect(screen.getByText('Engine v0.1.3')).toBeTruthy();
  });

  it('a version that does not parse: the raw text, nothing more, never a warning', async () => {
    renderPage(alpha('lem-dev'), 'v0.1.4');
    expect(await screen.findByText('Engine lem-dev')).toBeTruthy();
    expect(screen.queryByText('Update available')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Engine update' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a version that is markup is shown as text', async () => {
    renderPage(alpha('<b>x</b>'), 'v0.1.4');
    expect(await screen.findByText('Engine <b>x</b>')).toBeTruthy();
    expect(document.querySelector('b')).toBeNull();
  });

  it('never said (no hello since the control plane kept it): no version line', async () => {
    renderPage(alpha(undefined), 'v0.1.4');
    await screen.findByRole('list', { name: 'Terminals' });
    expect(screen.queryByText(/^Engine /)).toBeNull();
    expect(screen.queryByText('Update available')).toBeNull();
  });

  it('the latest release unknown (a development control plane): the version, never "update available"', async () => {
    renderPage(alpha('lem-0.1.3'), undefined);
    expect(await screen.findByText('Engine v0.1.3')).toBeTruthy();
    expect(screen.queryByText('Update available')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Engine update' })).toBeNull();
  });

  it('a removed machine shows neither', async () => {
    renderPage(alpha('lem-0.1.3', { status: 'revoked' }), 'v0.1.4');
    await screen.findByText(/This machine was removed/);
    expect(screen.queryByText('Engine v0.1.3')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Engine update' })).toBeNull();
  });
});

describe('the machine list', () => {
  it("each row: its engine's version, and the badge only where it is behind", async () => {
    renderSignedIn(<MachineList />, {
      api: {
        machines: async () => ({
          machines: [
            machine('m_1', 'alpha', { engine_version: 'lem-0.1.3' }),
            machine('m_2', 'beta', { engine_version: 'lem-0.1.4', online: false }),
            machine('m_3', 'gamma', { engine_version: 'lem-dev' }),
            machine('m_4', 'delta'),
          ],
        }),
        resources: async (id: string) => list(id, []),
      },
      lem: { session: session('v0.1.4') },
    });
    const rows = within(await screen.findByRole('list', { name: 'Machines' })).getAllByRole('listitem');
    const row = (alias: string) => rows.find((r) => r.textContent?.includes(alias))?.textContent ?? '';
    expect(row('alpha')).toContain('Engine v0.1.3');
    expect(row('alpha')).toContain('Update available');
    expect(row('beta')).toContain('Engine v0.1.4');
    expect(row('beta')).not.toContain('Update available');
    expect(row('gamma')).toContain('Engine lem-dev');
    expect(row('gamma')).not.toContain('Update available');
    expect(row('delta')).not.toContain('Engine');
  });
});

describe("a terminal's dialog: touch scrollback needs Lem Engine v0.1.4", () => {
  const NEEDS = 'Scrolling back with touch at the prompt needs Lem Engine v0.1.4 or newer. ';

  function renderDialog(
    m: MachineSummary,
    ref: ResourceRef = SHELL.ref,
    installCommand: string | null = INSTALL,
  ) {
    return renderSignedIn(<OpenDialog request={{ kind: 'resource', machineId: 'm_1', ref }} />, {
      api: {
        machines: async () => ({ machines: [m] }),
        resources: async (id: string) => list(id, [SHELL, app('a_1', 'ollama', 11434)]),
      },
      lem: { session: session('v0.1.4'), cfg: { installCommand } as Lem['cfg'] },
    });
  }

  it('on a machine known to be older: the line, with the installer (lem update cannot update it)', async () => {
    renderDialog(alpha('lem-0.1.3'));
    const dialog = await screen.findByRole('dialog', { name: 'shell' });
    expect((await within(dialog).findByTestId('engine-hint')).textContent).toBe(
      `${NEEDS}Run the Lem installer on alpha: ${INSTALL}`,
    );
  });

  it('with no install line configured: the installer, in words', async () => {
    renderDialog(alpha('lem-0.1.3'), SHELL.ref, null);
    const dialog = await screen.findByRole('dialog', { name: 'shell' });
    expect((await within(dialog).findByTestId('engine-hint')).textContent).toBe(
      `${NEEDS}Run the Lem installer again on alpha.`,
    );
  });

  it('none on v0.1.4 or newer, its release candidate, an unknown version or none', async () => {
    for (const engine of ['lem-0.1.4', 'lem-0.2.0', 'lem-0.1.4-rc.1', 'lem-dev', undefined]) {
      renderDialog(alpha(engine));
      const dialog = await screen.findByRole('dialog', { name: 'shell' });
      await within(dialog).findByText('Terminal session');
      expect(within(dialog).queryByTestId('engine-hint'), String(engine)).toBeNull();
      cleanup();
    }
  });

  it("none in an app's dialog", async () => {
    renderDialog(alpha('lem-0.1.3'), { kind: 'app', id: 'a_1' });
    const dialog = await screen.findByRole('dialog', { name: 'ollama' });
    await within(dialog).findByText('Web app');
    expect(within(dialog).queryByTestId('engine-hint')).toBeNull();
  });
});
