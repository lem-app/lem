// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOperation, TURN_MS } from '@/api/operations';
import type { MachineSummary, MeResponse, OperationDoc } from '@/api/types';
import { MachinesSection } from '@/components/MachineList';
import { MachineView } from '@/components/MachineView';
import { UPDATE_TIMING, updates } from '@/lib/machine-update';
import { list, machine, renderSignedIn } from '@/test-utils';

vi.mock('@/api/operations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
}));
const ran = vi.mocked(runOperation);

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

const alpha = (over: Partial<MachineSummary> = {}) =>
  machine('m_1', 'alpha', { engine_version: 'lem-0.2.2', ...over });

// machines() answers each call from the next entry, keeping the last.
function render(ui: React.ReactElement, seq: MachineSummary[], latest: string | null = 'v0.2.3') {
  let i = 0;
  const machines = vi.fn(async () => ({ machines: seq.slice(Math.min(i++, seq.length - 1)).slice(0, 1) }));
  renderSignedIn(ui, {
    api: { machines, resources: async (id: string) => list(id, []) },
    lem: { session: session(latest ?? undefined) },
  });
  return machines;
}

const docs = (): OperationDoc[] => ran.mock.calls.map((c) => c[4]);

beforeEach(() => {
  ran.mockReset();
  updates.clear('m_1');
  UPDATE_TIMING.pollMs = 5;
  UPDATE_TIMING.timeoutMs = 200;
  history.replaceState(null, '', '/machines');
});
afterEach(cleanup);

describe('updating a machine from the machines page', () => {
  it('the dialog names both versions and says terminals keep running; the row shows progress, then the result', async () => {
    ran.mockResolvedValue({ ok: true });
    render(<MachinesSection />, [alpha(), alpha(), alpha({ engine_version: 'lem-0.2.3' })]);
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
    const d = await screen.findByRole('dialog', { name: 'Update alpha' });
    expect(d.textContent).toContain('Lem Engine on alpha goes from v0.2.2 to v0.2.3.');
    expect(d.textContent).toContain('Open terminals keep running');
    expect(ran).not.toHaveBeenCalled();
    fireEvent.click(within(d).getByRole('button', { name: 'Update to v0.2.3' }));
    expect(await screen.findByText('Updating to v0.2.3…')).toBeTruthy();
    expect(docs()).toEqual([
      {
        kind: 'machine.update',
        key: expect.any(String),
        target: { kind: 'machine', id: 'm_1' },
        args: { version: '0.2.3' },
      },
    ]);
    expect(ran.mock.calls[0]?.[6]).toMatchObject({ turnMs: TURN_MS });
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
    expect(await screen.findByText('Updated to v0.2.3')).toBeTruthy();
  });

  it('Cancel sends nothing', async () => {
    render(<MachinesSection />, [alpha()]);
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
    const d = await screen.findByRole('dialog', { name: 'Update alpha' });
    fireEvent.click(within(d).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(ran).not.toHaveBeenCalled();
  });

  it("a refusal is shown in the engine's words", async () => {
    ran.mockResolvedValue({
      ok: false,
      error: { code: 'busy', message: 'An update is already running on this machine.', retryable: true },
    });
    render(<MachinesSection />, [alpha()]);
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Update to v0.2.3' }),
    );
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Update to v0.2.3 failed: An update is already running on this machine.',
    );
  });

  it('a machine that never reports the new version: says so, and what to do', async () => {
    ran.mockResolvedValue({ ok: true });
    render(<MachinesSection />, [alpha()]);
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Update to v0.2.3' }),
    );
    expect((await screen.findByRole('alert', {}, { timeout: 2000 })).textContent).toBe(
      'Update to v0.2.3 failed: The update to v0.2.3 did not finish. Run lem update on alpha to see why.',
    );
  });

  it('no button: an engine before machine.update, offline, current, or no release to offer', async () => {
    for (const [m, latest] of [
      [alpha({ engine_version: 'lem-0.2.1' }), 'v0.2.3'],
      [alpha({ online: false }), 'v0.2.3'],
      [alpha({ engine_version: 'lem-0.2.3' }), 'v0.2.3'],
      [alpha(), null],
    ] as const) {
      render(<MachinesSection />, [m], latest);
      expect(await screen.findByText('alpha')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
      cleanup();
    }
  });

  it('the hover covers the whole row, the Update column too, with or without the button', async () => {
    renderSignedIn(<MachinesSection />, {
      api: {
        machines: async () => ({
          machines: [alpha(), machine('m_2', 'beta', { engine_version: 'lem-0.2.2', online: false })],
        }),
        resources: async (id: string) => list(id, []),
      },
      lem: { session: session('v0.2.3') },
    });
    await screen.findByRole('button', { name: 'Update' });
    const rows = ['Machines', 'Offline machines'].flatMap((name) =>
      within(screen.getByRole('list', { name })).getAllByRole('listitem'),
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.className).toContain('hover:bg-subtle');
      expect(within(row).getByRole('link').className).not.toContain('hover:bg-');
    }
  });
});

describe('the machine page', () => {
  it('an engine that takes the request: the button in place of the command', async () => {
    history.replaceState(null, '', '/machines/m_1');
    render(<MachineView machineId="m_1" />, [alpha()]);
    const region = await screen.findByRole('region', { name: 'Engine update' });
    expect(region.textContent).toContain('alpha runs Lem Engine v0.2.2.');
    expect(within(region).getByRole('button', { name: 'Update' })).toBeTruthy();
    expect(within(region).queryByText('lem update')).toBeNull();
  });

  it('an older engine: lem update to copy, as before', async () => {
    history.replaceState(null, '', '/machines/m_1');
    render(<MachineView machineId="m_1" />, [alpha({ engine_version: 'lem-0.2.1' })]);
    const region = await screen.findByRole('region', { name: 'Engine update' });
    expect(within(region).getByText('lem update')).toBeTruthy();
    expect(within(region).queryByRole('button', { name: 'Update' })).toBeNull();
  });
});
