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

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import { awaitInventory, runOperation } from '@/api/operations';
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

/** A dialog for `request` on alpha (`m`), listing `items` until a rename ran, then `after`. */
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
  it('prefills and selects the name; Save waits for a change; Enter renames it, and it closes', async () => {
    setup(renameShell, [SHELL, LOGS], [{ ...SHELL, label: 'build logs' }, LOGS]);
    const d = await screen.findByRole('dialog', { name: 'Rename terminal' });
    expect(d.textContent).toContain('On alpha');
    const f = field(d);
    await waitFor(() => expect(f.value).toBe('shell'));
    expect(document.activeElement).toBe(f);
    expect([f.selectionStart, f.selectionEnd]).toEqual([0, 5]);
    expect(save(d).disabled).toBe(true);
    fireEvent.change(f, { target: { value: '   ' } });
    expect(save(d).disabled).toBe(true);
    fireEvent.change(f, { target: { value: ' build logs ' } });
    expect(save(d).disabled).toBe(false);
    fireEvent.submit(f.form as HTMLFormElement);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(docs()).toHaveLength(1);
    expect(docs()[0]).toMatchObject({
      kind: 'terminal.rename',
      target: { kind: 'terminal', id: 't_1' },
      args: { label: 'build logs' },
    });
    expect(ran.mock.calls[0]?.[2]).toBe('m_1');
    expect(vi.mocked(awaitInventory)).toHaveBeenCalledWith(expect.anything(), 'm_1', docs()[0], undefined);
  });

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

  it("the engine's refusal shows as it is, and the dialog stays", async () => {
    setup(renameShell);
    ran.mockResolvedValueOnce({
      ok: false,
      error: {
        code: 'name_taken',
        message: 'This machine already has a terminal named Shell 3.',
        retryable: false,
      },
    });
    const d = await screen.findByRole('dialog', { name: 'Rename terminal' });
    await waitFor(() => expect(field(d).value).toBe('shell'));
    fireEvent.change(field(d), { target: { value: 'shell 3' } });
    fireEvent.click(save(d));
    expect(await within(d).findByRole('alert')).toHaveProperty(
      'textContent',
      'This machine already has a terminal named Shell 3.',
    );
    expect(screen.getByRole('dialog', { name: 'Rename terminal' })).toBe(d);
    expect(save(d).disabled).toBe(false);
  });

  it('Cancel and Escape close it, renaming nothing', async () => {
    setup(renameShell);
    let d = await screen.findByRole('dialog', { name: 'Rename terminal' });
    fireEvent.click(within(d).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    cleanup();
    setup(renameShell);
    d = await screen.findByRole('dialog', { name: 'Rename terminal' });
    fireEvent.change(field(d), { target: { value: 'other' } });
    fireEvent(d, new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(docs()).toEqual([]);
  });

  it('while the machine is offline, it cannot be renamed, and says so', async () => {
    setup(renameShell, undefined, undefined, { ...ALPHA, online: false });
    const d = await screen.findByRole('dialog', { name: 'Rename terminal' });
    const why = await within(d).findByText(
      'The machine is offline: you can rename this terminal once it is back.',
    );
    expect(field(d).disabled).toBe(true);
    expect(field(d).getAttribute('aria-describedby')).toBe(why.id);
    expect(save(d).disabled).toBe(true);
  });

  it('an engine known to be older cannot rename: what to run (the installer: lem update cannot update it)', async () => {
    setup(renameShell, undefined, undefined, { ...ALPHA, engine_version: 'lem-0.1.3' });
    const d = await screen.findByRole('dialog', { name: 'Rename terminal' });
    expect(
      await within(d).findByText(
        'Renaming needs Lem Engine v0.1.4 or newer. Run the Lem installer again on alpha.',
      ),
    ).toBeTruthy();
    expect(field(d).disabled).toBe(true);
    expect(save(d).disabled).toBe(true);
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

  it('an app is renamed by app.rename, against the names of the apps', async () => {
    setup({ kind: 'rename', machineId: 'm_1', ref: WEB.ref }, [SHELL, WEB, app('a_2', 'grafana', 3000)]);
    const d = await screen.findByRole('dialog', { name: 'Rename app' });
    await waitFor(() => expect(field(d).value).toBe('web'));
    fireEvent.change(field(d), { target: { value: 'GRAFANA' } });
    expect(within(d).getByText('This machine already has an app named GRAFANA. Try GRAFANA 2.')).toBeTruthy();
    fireEvent.change(field(d), { target: { value: 'shell' } });
    fireEvent.click(save(d));
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(docs()[0]).toMatchObject({
      kind: 'app.rename',
      target: { kind: 'app', id: 'a_1' },
      args: { label: 'shell' },
    });
  });

  it("the resource dialog's Rename opens it in its place", async () => {
    setup({ kind: 'resource', machineId: 'm_1', ref: SHELL.ref });
    const details = await screen.findByRole('dialog', { name: 'shell' });
    fireEvent.click(await within(details).findByRole('button', { name: 'Rename' }));
    const d = await screen.findByRole('dialog', { name: 'Rename terminal' });
    expect(screen.getAllByRole('dialog')).toEqual([d]);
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

  it("the machine page's Rename: another machine's name is refused here; a new one is saved and the lists read again", async () => {
    const renameMachine = vi.fn(async () => {});
    const { calls } = view({ renameMachine });
    fireEvent.click(await screen.findByRole('button', { name: 'Rename' }));
    const d = screen.getByRole('dialog', { name: 'Rename machine' });
    const f = field(d);
    await waitFor(() => expect(f.value).toBe('alpha'));
    expect(save(d).disabled).toBe(true);
    fireEvent.change(f, { target: { value: 'beta' } });
    expect(within(d).getByText('You already have a machine named beta.')).toBeTruthy();
    expect(save(d).disabled).toBe(true);
    fireEvent.change(f, { target: { value: 'Alpha' } });
    expect(f.getAttribute('aria-invalid')).toBe('false');
    fireEvent.change(f, { target: { value: ' workstation ' } });
    const reads = calls.reads;
    fireEvent.submit(f.form as HTMLFormElement);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(renameMachine).toHaveBeenCalledWith('m_1', 'workstation');
    expect(calls.reads).toBeGreaterThan(reads);
  });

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

  it("the control plane's alias_taken is said as the same sentence", async () => {
    const renameMachine = vi.fn(async () => {
      throw new ProblemError({ type: 'about:blank', title: 'Name taken', status: 409, code: 'alias_taken' });
    });
    view({ renameMachine });
    fireEvent.click(await screen.findByRole('button', { name: 'Rename' }));
    const d = screen.getByRole('dialog', { name: 'Rename machine' });
    await waitFor(() => expect(field(d).value).toBe('alpha'));
    fireEvent.change(field(d), { target: { value: 'gamma' } });
    fireEvent.click(save(d));
    expect((await within(d).findByRole('alert')).textContent).toBe('You already have a machine named gamma.');
  });

  it('a removed machine has no Rename', async () => {
    view({}, [{ ...ALPHA, status: 'revoked' }]);
    expect(await screen.findByText(/This machine was removed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Rename' })).toBeNull();
  });
});
