// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import { runOperation } from '@/api/operations';
import type { InventoryItem, MachineSummary, OperationDoc } from '@/api/types';
import { MachineView } from '@/components/MachineView';
import { app, list, machine, OpenDialog, renderSignedIn, terminal } from '@/test-utils';
import type { DialogRequest } from './controller';

// Only the round trip to the machine is replaced; the documents are real.
vi.mock('@/api/operations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
  awaitInventory: vi.fn(async () => true),
}));
const ran = vi.mocked(runOperation);
const docs = (): OperationDoc[] => ran.mock.calls.map((c) => c[3]);

const SHELL = terminal('t_1', 'shell');
const LOGS = terminal('t_2', 'logs');
const WEB = app('a_1', 'web', 5173);
const ALPHA = machine('m_1', 'alpha', { engine_version: 'lem-0.1.4' });

function setup(
  request: DialogRequest,
  items: InventoryItem[] = [SHELL, LOGS, WEB],
  after: InventoryItem[] = items,
  m: MachineSummary = ALPHA,
) {
  let done = false;
  ran.mockImplementation(async () => {
    done = true;
    return { ok: true };
  });
  const resources = vi.fn(async (id: string) => list(id, done ? after : items));
  return renderSignedIn(<OpenDialog request={request} />, {
    api: { machines: async () => ({ machines: [m] }), resources },
  });
}

const renameShell: DialogRequest = { kind: 'rename', machineId: 'm_1', ref: SHELL.ref };
const field = (d: HTMLElement) => within(d).getByRole('textbox', { name: 'Name' }) as HTMLInputElement;
const save = (d: HTMLElement) => within(d).getByRole('button', { name: 'Save' }) as HTMLButtonElement;

beforeEach(() => {
  ran.mockReset();
  history.replaceState(null, '', '/workspace');
});
afterEach(cleanup);

describe('renaming a terminal', () => {
  it('a name another terminal on the machine has is refused here, with one to try; its own name, recased, is not', async () => {
    setup(renameShell);
    const d = await screen.findByRole('dialog', { name: 'Rename terminal' });
    const f = field(d);
    await waitFor(() => expect(f.value).toBe('shell'));
    fireEvent.change(f, { target: { value: 'Logs ' } });
    const err = within(d).getByText('This machine already has a terminal named Logs. Try Logs 2.');
    expect(f.getAttribute('aria-invalid')).toBe('true');
    expect(f.getAttribute('aria-describedby')).toBe(err.id);
    expect(save(d).disabled).toBe(true);
    // An app's name is another namespace.
    fireEvent.change(f, { target: { value: 'web' } });
    expect(f.getAttribute('aria-invalid')).toBe('false');
    fireEvent.change(f, { target: { value: 'Shell' } });
    expect(f.getAttribute('aria-invalid')).toBe('false');
    expect(save(d).disabled).toBe(false);
  });

  it("a placeholder (no labels key here) is neither the field's value nor a name another holds", async () => {
    const hidden = { ...SHELL, label: 'Terminal T_1', unnamed: true as const };
    const other = { ...LOGS, label: 'Terminal T_2', unnamed: true as const };
    setup(renameShell, [hidden, other, WEB]);
    const d = await screen.findByRole('dialog', { name: 'Rename terminal' });
    const f = field(d);
    await waitFor(() => expect(f.disabled).toBe(false));
    expect(f.value).toBe('');
    fireEvent.change(f, { target: { value: 'Terminal T_2' } });
    expect(save(d).disabled).toBe(false);
    fireEvent.submit(f.form as HTMLFormElement);
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(docs()[0]?.args).toEqual({ label: 'Terminal T_2' });
  });

  it('a name over 64 bytes is refused here, though under 64 characters (multi-byte text)', async () => {
    setup(renameShell);
    const d = await screen.findByRole('dialog', { name: 'Rename terminal' });
    const f = field(d);
    await waitFor(() => expect(f.value).toBe('shell'));
    fireEvent.change(f, { target: { value: '日本語'.repeat(8) } }); // 24 characters, 72 bytes
    const err = within(d).getByText(
      'This name is too long: names can be at most 64 bytes, and some characters take several.',
    );
    expect(f.getAttribute('aria-invalid')).toBe('true');
    expect(f.getAttribute('aria-describedby')).toBe(err.id);
    expect(save(d).disabled).toBe(true);
    fireEvent.submit(f.form as HTMLFormElement);
    expect(docs()).toEqual([]);
    fireEvent.change(f, { target: { value: '日本語'.repeat(7) } }); // 63 bytes
    expect(f.getAttribute('aria-invalid')).toBe('false');
    expect(save(d).disabled).toBe(false);
  });

  it('an engine whose version cannot tell may try; its not_found says what it likely means', async () => {
    setup(renameShell, undefined, undefined, { ...ALPHA, engine_version: 'lem-dev' });
    ran.mockResolvedValueOnce({
      ok: false,
      error: { code: 'not_found', message: 'not found', retryable: false },
    });
    const d = await screen.findByRole('dialog', { name: 'Rename terminal' });
    await waitFor(() => expect(field(d).value).toBe('shell'));
    fireEvent.change(field(d), { target: { value: 'build' } });
    fireEvent.click(save(d));
    expect((await within(d).findByRole('alert')).textContent).toBe(
      'alpha did not rename it. Renaming needs Lem Engine v0.1.4 or newer. Run the Lem installer again on alpha.',
    );
  });
});

describe('renaming a machine', () => {
  function view(api: Partial<Api>, machines = [ALPHA, machine('m_2', 'Beta')]) {
    const calls = { reads: 0 };
    return {
      calls,
      ...renderSignedIn(<MachineView machineId="m_1" />, {
        api: {
          machines: async () => {
            calls.reads++;
            return { machines };
          },
          resources: async (id: string) => list(id, []),
          ...api,
        },
      }),
    };
  }

  it('works while the machine is offline', async () => {
    const renameMachine = vi.fn(async () => {});
    view({ renameMachine }, [{ ...ALPHA, online: false }]);
    fireEvent.click(await screen.findByRole('button', { name: 'Rename' }));
    const d = screen.getByRole('dialog', { name: 'Rename machine' });
    await waitFor(() => expect(field(d).value).toBe('alpha'));
    expect(field(d).disabled).toBe(false);
    fireEvent.change(field(d), { target: { value: 'cold' } });
    fireEvent.click(save(d));
    await waitFor(() => expect(renameMachine).toHaveBeenCalledWith('m_1', 'cold'));
  });
});
