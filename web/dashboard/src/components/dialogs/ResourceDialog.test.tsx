// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { awaitInventory, runOperation, TURN_MS } from '@/api/operations';
import type { InventoryItem, MachineSummary, OperationDoc } from '@/api/types';
import { fakeWorkspace, list, machine, OpenDialog, renderSignedIn, terminal } from '@/test-utils';
import type { DialogRequest } from './controller';

// Only the round trip to the machine is replaced; the documents are real.
vi.mock('@/api/operations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
  awaitInventory: vi.fn(async () => true),
}));
const ran = vi.mocked(runOperation);
const awaited = vi.mocked(awaitInventory);
const docs = (): OperationDoc[] => ran.mock.calls.map((c) => c[4]);

const SHELL = terminal('t_1', 'shell');
const ALPHA = machine('m_1', 'alpha');

function setup(
  ref: DialogRequest & { kind: 'resource' },
  items: InventoryItem[],
  after = items,
  on: () => MachineSummary = () => ALPHA,
) {
  let done = false;
  ran.mockImplementation(async () => {
    done = true;
    return { ok: true };
  });
  const resources = vi.fn(async (id: string) => list(id, done ? after : items));
  const r = renderSignedIn(<OpenDialog request={ref} />, {
    api: { machines: async () => ({ machines: [on()] }), resources },
  });
  return { ...r, resources };
}

const shellRequest: DialogRequest = { kind: 'resource', machineId: 'm_1', ref: SHELL.ref };

beforeEach(() => {
  ran.mockReset();
  awaited.mockClear();
  history.replaceState(null, '', '/machines/m_1');
});
afterEach(cleanup);

describe('a terminal', () => {
  it('Agent view is here while a session has its place in the pane’s menu, and asks once the dialog is gone', async () => {
    const never = () => () => {};
    let bar: object | null = { state: 'idle', layout: 'agent' };
    const askAgent = vi.fn(() => expect(screen.queryByRole('dialog'), 'asked from under it').toBeNull());
    const host = {
      hasAgentSetup: () => true,
      onAgentSetup: never,
      agent: () => bar,
      onAgent: never,
      askAgent,
    };
    const tab = {
      id: 'tab-1',
      ref: SHELL.ref,
      label: 'shell',
      machineId: 'm_1',
      machineAlias: 'alpha',
      host,
    };
    const workspace = fakeWorkspace();
    const snapshot = { ...workspace.snapshot, tabs: [tab] };
    const show = () =>
      renderSignedIn(<OpenDialog request={{ ...shellRequest, tabId: 'tab-1' }} />, {
        api: { machines: async () => ({ machines: [ALPHA] }), resources: async (id) => list(id, [SHELL]) },
        lem: { workspace: { ...workspace, snapshot } as never },
      });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Agent view' }));
    expect(askAgent).toHaveBeenCalledTimes(1);
    cleanup();
    bar = null;
    show();
    expect(await screen.findByRole('button', { name: 'Terminal details' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Agent view' }), 'the menu has it').toBeNull();
  });

  it('Stop terminal only asks; the question names it and has Cancel focused', async () => {
    setup(shellRequest, [SHELL]);
    const dialog = await screen.findByRole('dialog', { name: 'shell' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Stop terminal' }));
    const ask = within(dialog).getByRole('alertdialog', { name: 'Stop shell' });
    expect(ask.textContent).toContain('Stop the terminal shell?');
    expect(ask.textContent).toContain(
      'The programs running in it end and its open tabs close. This cannot be undone.',
    );
    expect(document.activeElement).toBe(within(ask).getByRole('button', { name: 'Cancel' }));
    expect(docs()).toEqual([]);
  });

  it('once confirmed, stops it, reads the list again and closes', async () => {
    const { resources } = setup(shellRequest, [SHELL], [terminal('t_1', 'shell', { state: 'stopped' })]);
    const dialog = await screen.findByRole('dialog', { name: 'shell' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Stop terminal' }));
    const reads = resources.mock.calls.length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop shell' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(docs()).toHaveLength(1);
    expect(docs()[0]).toMatchObject({ kind: 'terminal.stop', target: { kind: 'terminal', id: 't_1' } });
    expect(ran.mock.calls[0]?.[3]).toBe('m_1');
    expect(ran.mock.calls[0]?.[6]).toMatchObject({ turnMs: TURN_MS });
    expect(awaited).toHaveBeenCalledWith(expect.anything(), 'm_1', docs()[0], undefined);
    expect(resources.mock.calls.length).toBeGreaterThan(reads);
  });

  it('a refusal shows in the dialog, which stays open', async () => {
    setup(shellRequest, [SHELL]);
    ran.mockResolvedValueOnce({
      ok: false,
      error: { code: 'busy', message: 'The machine is busy.', retryable: true },
    });
    const dialog = await screen.findByRole('dialog', { name: 'shell' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Stop terminal' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop shell' }));
    expect(await within(dialog).findByText('The machine is busy.')).toBeTruthy();
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'shell' })).toBe(dialog);
    // Focus moves in an effect, which may run after the text shows.
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Stop terminal' })),
    );
  });
});

describe('on an offline machine', () => {
  const day = 24 * 3600_000;
  const OFF = machine('m_1', 'alpha', { online: false, last_seen: Date.now() - 2 * day - 60_000 });
  const STOP_WAIT = 'The machine is offline: you can stop this terminal once it is back.';
  const disabled = (dialog: HTMLElement, name: string) =>
    (within(dialog).getByRole('button', { name }) as HTMLButtonElement).disabled;

  it('a running terminal: "machine offline", what it last reported; no Open, no Stop, and why', async () => {
    setup(shellRequest, [SHELL], [SHELL], () => OFF);
    const dialog = await screen.findByRole('dialog', { name: 'shell' });
    expect(await within(dialog).findByText('machine offline')).toBeTruthy();
    expect(dialog.textContent).toContain('was running · last seen 2 d ago');
    expect(within(dialog).queryByText('running')).toBeNull();
    expect(dialog.querySelector('.bg-green-600')).toBeNull();
    expect(disabled(dialog, 'Open')).toBe(true);
    const stop = within(dialog).getByRole('button', { name: 'Stop terminal' });
    expect((stop as HTMLButtonElement).disabled).toBe(true);
    const why = within(dialog).getByText(STOP_WAIT);
    expect(stop.getAttribute('aria-describedby')).toBe(why.id);
    fireEvent.click(stop);
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(docs()).toEqual([]);
  });

  it('the machine going offline while it asks takes the question away', async () => {
    let on = ALPHA;
    const { store } = setup(shellRequest, [SHELL], [SHELL], () => on);
    const dialog = await screen.findByRole('dialog', { name: 'shell' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Stop terminal' }));
    expect(within(dialog).getByRole('alertdialog', { name: 'Stop shell' })).toBeTruthy();
    on = OFF;
    await act(async () => {
      await store.reload();
    });
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(disabled(dialog, 'Stop terminal')).toBe(true);
    expect(within(dialog).getByText(STOP_WAIT)).toBeTruthy();
    // Back online, it is not asked again by itself.
    on = ALPHA;
    await act(async () => {
      await store.reload();
    });
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(disabled(dialog, 'Stop terminal')).toBe(false);
    expect(docs()).toEqual([]);
  });
});
