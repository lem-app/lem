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
import { runOperation } from '@/api/operations';
import type { AppItem, OperationDoc, TerminalItem } from '@/api/types';
import { list, machine, renderSignedIn } from '@/test-utils';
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
  return renderSignedIn(<MachineView machineId="m_1" />, {
    api: {
      machines: async () => ({ machines: [machine('m_1', 'alpha')] }),
      resources: async (id: string) => list(id, [TERMINAL, APP]),
    },
  });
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

describe('a machine not in the list', () => {
  it('is looked up once more (just enrolled) before the page says there is none', async () => {
    let machines = [machine('m_1', 'alpha')];
    const { store } = renderSignedIn(<MachineView machineId="m_2" />, {
      api: {
        machines: async () => {
          const out = { machines };
          machines = [machine('m_1', 'alpha'), machine('m_2', 'fresh')];
          return out;
        },
        resources: async (id: string) => list(id, [TERMINAL]),
      },
    });
    expect(await screen.findByRole('heading', { name: 'fresh' })).toBeTruthy();
    expect(await screen.findByRole('list', { name: 'Terminals' })).toBeTruthy();
    expect(screen.queryByText('There is no such machine in your account.')).toBeNull();
    expect(store.getSnapshot().active).toHaveLength(2);
  });

  it('says so when it is still not there', async () => {
    renderSignedIn(<MachineView machineId="m_9" />, {
      api: {
        machines: async () => ({ machines: [machine('m_1', 'alpha')] }),
        resources: async (id: string) => list(id, []),
      },
    });
    expect(await screen.findByText('There is no such machine in your account.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove machine' })).toBeNull();
  });
});

describe('creating from the machine page', () => {
  it('New terminal and Connect app open their dialogs, run on this machine', async () => {
    renderView();
    await screen.findByRole('list', { name: 'Terminals' });
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }));
    const terminal = screen.getByRole('dialog', { name: 'New terminal' });
    expect((within(terminal).getByLabelText('Run on') as HTMLSelectElement).value).toBe('m_1');
    fireEvent.click(screen.getByRole('button', { name: 'Connect app' }));
    expect(screen.queryByRole('dialog', { name: 'New terminal' })).toBeNull();
    const app = screen.getByRole('dialog', { name: 'Connect an app' });
    expect((within(app).getByLabelText('Run on') as HTMLSelectElement).value).toBe('m_1');
    expect(docs()).toEqual([]);
  });
});
