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
    expect(screen.getByText('On the machine, install the Lem agent')).toBeTruthy();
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
