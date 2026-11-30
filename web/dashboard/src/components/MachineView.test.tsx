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

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import type { Api } from '@/api/client';
import { runOperation } from '@/api/operations';
import type { AppItem, OperationDoc, TerminalItem } from '@/api/types';
import { MachineView } from './MachineView';

// Only the round trip to the machine is replaced; the documents are real.
vi.mock('@/api/operations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/operations')>()),
  runOperation: vi.fn(async () => ({ ok: true })),
  awaitInventory: vi.fn(async () => true),
}));
const ran = vi.mocked(runOperation);

const TERMINAL: TerminalItem = {
  ref: { kind: 'terminal', id: 't_1' },
  label: 'shell',
  created_at: 0,
  updated_at: 0,
  state: 'running',
  attached: 0,
};
const APP: AppItem = {
  ref: { kind: 'app', id: 'a_1' },
  label: 'ollama',
  created_at: 0,
  updated_at: 0,
  upstream: { kind: 'loopback', port: 11434, family: 'v4' },
  published: true,
  reachability: 'reachable',
};

function renderView() {
  const api = {
    machines: async () => ({
      machines: [{ machine_id: 'm_1', alias: 'alpha', status: 'active', online: true, key_version: 1 }],
    }),
    resources: async () => ({ resources: [TERMINAL, APP], unknown: [] }),
  } as unknown as Api;
  const workspace = { subscribe: () => () => {}, snapshot: { waiting: 0 }, open: async () => {} };
  const lem = { api, signaling: {}, workspace } as unknown as Lem;
  return render(
    <LemContext.Provider value={lem}>
      <MachineView machineId="m_1" />
    </LemContext.Provider>,
  );
}

const docs = (): OperationDoc[] => ran.mock.calls.map((c) => c[3]);

async function row(list: 'Terminals' | 'Apps'): Promise<HTMLElement> {
  const items = within(await screen.findByRole('list', { name: list })).getAllByRole('listitem');
  return items[0] as HTMLElement;
}

beforeEach(() => ran.mockClear());
afterEach(cleanup);

describe('stopping a terminal and deleting an app ask first', () => {
  it('one click on Stop only asks; the question names the terminal and has Cancel focused', async () => {
    renderView();
    fireEvent.click(within(await row('Terminals')).getByRole('button', { name: 'Stop' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Stop shell' });
    expect(dialog.textContent).toContain('Stop the terminal shell?');
    expect(dialog.textContent).toContain('The programs running in it end');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(docs()).toEqual([]);
  });

  it('stops the terminal once confirmed', async () => {
    renderView();
    fireEvent.click(within(await row('Terminals')).getByRole('button', { name: 'Stop' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Stop shell' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop shell' }));
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(docs()[0]).toMatchObject({ kind: 'terminal.stop', target: { kind: 'terminal', id: 't_1' } });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('Escape cancels the stop', async () => {
    renderView();
    fireEvent.click(within(await row('Terminals')).getByRole('button', { name: 'Stop' }));
    screen.getByRole('alertdialog', { name: 'Stop shell' });
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(within(await row('Terminals')).getByRole('button', { name: 'Stop' }));
    expect(docs()).toEqual([]);
  });

  it('one click on Delete only asks; the question names the app and says the program keeps running', async () => {
    renderView();
    fireEvent.click(within(await row('Apps')).getByRole('button', { name: 'Delete' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete ollama' });
    expect(dialog.textContent).toContain('Delete the app ollama?');
    expect(dialog.textContent).toContain('The program on port 11434 keeps running');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(docs()).toEqual([]);
  });

  it('deletes the app once confirmed', async () => {
    renderView();
    fireEvent.click(within(await row('Apps')).getByRole('button', { name: 'Delete' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete ollama' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete ollama' }));
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(docs()[0]).toMatchObject({ kind: 'app.delete', target: { kind: 'app', id: 'a_1' } });
  });

  it('Cancel keeps the app, and the focus goes back to Delete', async () => {
    renderView();
    fireEvent.click(within(await row('Apps')).getByRole('button', { name: 'Delete' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete ollama' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(within(await row('Apps')).getByRole('button', { name: 'Delete' }));
    expect(docs()).toEqual([]);
  });
});
