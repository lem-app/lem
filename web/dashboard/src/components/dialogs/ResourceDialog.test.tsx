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
import { awaitInventory, runOperation } from '@/api/operations';
import type { InventoryItem, OperationDoc } from '@/api/types';
import { app, list, machine, OpenDialog, renderSignedIn, terminal } from '@/test-utils';
import type { DialogRequest } from './controller';

// Only the round trip to the machine is replaced; the documents are real.
vi.mock('@/api/operations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/operations')>()),
  runOperation: vi.fn(),
  awaitInventory: vi.fn(async () => true),
}));
const ran = vi.mocked(runOperation);
const awaited = vi.mocked(awaitInventory);
const docs = (): OperationDoc[] => ran.mock.calls.map((c) => c[3]);

const SHELL = terminal('t_1', 'shell');
const OLLAMA = app('a_1', 'ollama', 11434);
const ALPHA = machine('m_1', 'alpha');

/** The resource dialog for `ref` on alpha (as `on` has it), whose list is `items` until an operation ran, then `after`. */
function setup(ref: DialogRequest & { kind: 'resource' }, items: InventoryItem[], after = items, on = ALPHA) {
  let done = false;
  ran.mockImplementation(async () => {
    done = true;
    return { ok: true };
  });
  const resources = vi.fn(async (id: string) => list(id, done ? after : items));
  const r = renderSignedIn(<OpenDialog request={ref} />, {
    api: { machines: async () => ({ machines: [on] }), resources },
  });
  return { ...r, resources };
}

const shellRequest: DialogRequest = { kind: 'resource', machineId: 'm_1', ref: SHELL.ref };
const ollamaRequest: DialogRequest = { kind: 'resource', machineId: 'm_1', ref: OLLAMA.ref };

beforeEach(() => {
  ran.mockReset();
  awaited.mockClear();
  history.replaceState(null, '', '/machines/m_1');
});
afterEach(cleanup);

describe('a terminal', () => {
  it('names it, its state and machine; Open opens it in the workspace', async () => {
    const { workspace } = setup(shellRequest, [SHELL]);
    const dialog = await screen.findByRole('dialog', { name: 'shell' });
    await within(dialog).findByText('Terminal session');
    expect(dialog.textContent).toContain('running');
    expect(dialog.textContent).toContain('alpha');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open' }));
    expect(workspace.open).toHaveBeenCalledWith('m_1', 'alpha', SHELL);
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(location.pathname).toBe('/workspace'));
  });

  it('a stopped one cannot be opened or stopped', async () => {
    setup(shellRequest, [terminal('t_1', 'shell', { state: 'exited', exit_code: 1 })]);
    const dialog = await screen.findByRole('dialog', { name: 'shell' });
    await within(dialog).findByText('exited');
    expect(dialog.textContent).toContain('exit code 1');
    expect((within(dialog).getByRole('button', { name: 'Open' }) as HTMLButtonElement).disabled).toBe(true);
    expect(
      (within(dialog).getByRole('button', { name: 'Stop terminal' }) as HTMLButtonElement).disabled,
    ).toBe(true);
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

  it('Cancel and Escape go back, the focus on Stop terminal', async () => {
    setup(shellRequest, [SHELL]);
    const dialog = await screen.findByRole('dialog', { name: 'shell' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Stop terminal' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Stop terminal' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop terminal' }));
    fireEvent.keyDown(within(dialog).getByRole('button', { name: 'Cancel' }), { key: 'Escape' });
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'shell' })).toBe(dialog);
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
    expect(ran.mock.calls[0]?.[2]).toBe('m_1');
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
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Stop terminal' }));
  });

  it('says so when it is no longer on the machine', async () => {
    setup(shellRequest, []);
    const dialog = await screen.findByRole('dialog', { name: 'Terminal' });
    expect(await within(dialog).findByText('This terminal is no longer on alpha.')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Stop terminal' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('an app', () => {
  it('shows its loopback address and reachability', async () => {
    setup(ollamaRequest, [app('a_1', 'ollama', 11434, { reachability: 'unreachable' })]);
    const dialog = await screen.findByRole('dialog', { name: 'ollama' });
    expect(await within(dialog).findByText('127.0.0.1:11434')).toBeTruthy();
    // One state line, by the status rule: reachable or not once connected.
    expect(within(dialog).getByText('not reachable')).toBeTruthy();
  });

  it('one not connected says so', async () => {
    setup(ollamaRequest, [app('a_1', 'ollama', 11434, { published: false })]);
    const dialog = await screen.findByRole('dialog', { name: 'ollama' });
    expect(await within(dialog).findByText('not connected')).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Open' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('on an offline machine', () => {
  const day = 24 * 3600_000;
  const OFF = machine('m_1', 'alpha', { online: false, last_seen: Date.now() - 2 * day - 60_000 });

  it('a running terminal: "machine offline", what it last reported, no Open; still Stop terminal', async () => {
    setup(shellRequest, [SHELL], [SHELL], OFF);
    const dialog = await screen.findByRole('dialog', { name: 'shell' });
    expect(await within(dialog).findByText('machine offline')).toBeTruthy();
    expect(dialog.textContent).toContain('was running · last seen 2 d ago');
    expect(within(dialog).queryByText('running')).toBeNull();
    expect(dialog.querySelector('.bg-green-600')).toBeNull();
    expect((within(dialog).getByRole('button', { name: 'Open' }) as HTMLButtonElement).disabled).toBe(true);
    // Stopping is left as it was: the control plane refuses it while the
    // machine is away, and the refusal shows here.
    expect(
      (within(dialog).getByRole('button', { name: 'Stop terminal' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('a reachable app: "machine offline", "was reachable", no Open', async () => {
    setup(ollamaRequest, [OLLAMA], [OLLAMA], { ...OFF, last_seen: undefined });
    const dialog = await screen.findByRole('dialog', { name: 'ollama' });
    expect(await within(dialog).findByText('machine offline')).toBeTruthy();
    expect(dialog.textContent).toContain('was reachable');
    expect(dialog.textContent).not.toContain('was reachable · last seen');
    expect(dialog.querySelector('.bg-green-600')).toBeNull();
    expect((within(dialog).getByRole('button', { name: 'Open' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('Delete app asks first, in the words of connecting', async () => {
    setup(ollamaRequest, [OLLAMA]);
    const dialog = await screen.findByRole('dialog', { name: 'ollama' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Delete app' }));
    const ask = within(dialog).getByRole('alertdialog', { name: 'Delete ollama' });
    expect(ask.textContent).toContain('Delete the app ollama?');
    expect(ask.textContent).toContain(
      'It is no longer connected and its open tabs close. The program on port 11434 keeps running, and you can connect it again.',
    );
    expect(ask.textContent).not.toMatch(/publish/i);
    expect(docs()).toEqual([]);
  });

  it('once confirmed, deletes it and closes', async () => {
    setup(ollamaRequest, [OLLAMA], []);
    const dialog = await screen.findByRole('dialog', { name: 'ollama' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Delete app' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete ollama' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(docs()).toEqual([
      expect.objectContaining({ kind: 'app.delete', target: { kind: 'app', id: 'a_1' } }),
    ]);
  });

  it('a thrown error shows in the dialog', async () => {
    setup(ollamaRequest, [OLLAMA]);
    ran.mockRejectedValueOnce(new Error('no result from the machine'));
    const dialog = await screen.findByRole('dialog', { name: 'ollama' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Delete app' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete ollama' }));
    expect(await within(dialog).findByText('no result from the machine')).toBeTruthy();
  });
});
