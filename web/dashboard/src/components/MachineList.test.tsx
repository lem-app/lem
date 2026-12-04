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

import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Lem } from '@/app-context';
import { list, machine, renderSignedIn } from '@/test-utils';
import { MachineList } from './MachineList';

const INSTALL = 'curl -fsSL https://get.lem.test/install.sh | sh';

function renderWith(installCommand: string | null) {
  return renderSignedIn(<MachineList />, {
    api: { machines: async () => ({ machines: [] }), resources: async () => list('m_1', []) },
    lem: { cfg: { installCommand } as Lem['cfg'] },
  });
}

afterEach(() => {
  cleanup();
  history.pushState(null, '', '/');
});

describe('no machines yet', () => {
  it('the command first, then the code; "I have a code" leads to /enroll', async () => {
    renderWith(INSTALL);
    await screen.findByText('Add your first machine');
    expect(screen.getByText('On the machine, run this in a terminal')).toBeTruthy();
    // The command once, and no button to click before running it.
    expect(screen.getAllByText(INSTALL)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Add machine' })).toBeNull();
    expect(screen.getByText('It shows a code and a link to this site.')).toBeTruthy();
    const have = screen.getByRole('button', { name: 'I have a code' });
    expect(
      screen.getByText(INSTALL).compareDocumentPosition(have) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(have);
    expect(location.pathname).toBe('/enroll');
  });

  it('without a command from the CP, still the way to type a code', async () => {
    renderWith(null);
    await screen.findByText('Add your first machine');
    expect(screen.getByText('On the machine, install Lem Engine')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'I have a code' })).toBeTruthy();
  });
});

describe('the machine list', () => {
  it('names each machine and its state; a row leads to its page', async () => {
    renderSignedIn(<MachineList />, {
      api: {
        machines: async () => ({
          machines: [machine('m_1', 'alpha'), machine('m_2', 'beta', { online: false })],
        }),
        resources: async (id: string) => list(id, []),
      },
    });
    const rows = within(await screen.findByRole('list', { name: 'Machines' })).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('alpha');
    expect(rows[0]?.textContent).toContain('online');
    expect(rows[1]?.textContent).toContain('beta');
    expect(rows[1]?.textContent).toContain('offline');
    expect(screen.getByRole('button', { name: 'Add machine' })).toBeTruthy();
    fireEvent.click(within(rows[1] as HTMLElement).getByRole('link'));
    expect(location.pathname).toBe('/machines/m_2');
  });
});

describe('removed machines', () => {
  const GONE = machine('m_3', 'old-laptop', { status: 'revoked', online: false });
  const renderList = (machines: ReturnType<typeof machine>[]) =>
    renderSignedIn(<MachineList />, {
      api: { machines: async () => ({ machines }), resources: async (id: string) => list(id, []) },
    });
  const names = (name: string) =>
    within(screen.getByRole('list', { name }))
      .getAllByRole('listitem')
      .map((li) => li.querySelector('.font-medium')?.textContent);

  afterEach(() => localStorage.clear());

  it('folded under Removed, closed until opened, below the others', async () => {
    renderList([machine('m_1', 'alpha'), GONE, machine('m_2', 'beta', { online: false })]);
    await screen.findByRole('list', { name: 'Machines' });
    expect(names('Machines')).toEqual(['alpha', 'beta']);
    const fold = screen.getByRole('button', { name: /^Removed/ });
    expect(fold.textContent).toBe('Removed1');
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('list', { name: 'Removed machines' })).toBeNull();
    expect(
      screen.getByRole('list', { name: 'Machines' }).compareDocumentPosition(fold) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(fold);
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    expect(names('Removed machines')).toEqual(['old-laptop']);
    expect(screen.getByRole('list', { name: 'Removed machines' }).textContent).toContain('Removed');
  });

  it('no fold when none is removed', async () => {
    renderList([machine('m_1', 'alpha')]);
    await screen.findByRole('list', { name: 'Machines' });
    expect(screen.queryByRole('button', { name: /^Removed/ })).toBeNull();
  });

  it('every machine removed: says so, and the fold is still there', async () => {
    renderList([GONE]);
    expect(await screen.findByText('All your machines were removed.')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Machines' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Removed/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add machine' })).toBeTruthy();
  });
});
