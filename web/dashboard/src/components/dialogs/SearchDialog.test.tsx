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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MachineSummary } from '@/api/types';
import { app, list, machine, OpenDialog, renderSignedIn, terminal } from '@/test-utils';
import type { DialogRequest } from './controller';

const ALPHA = machine('m_1', 'alpha');
const BETA = machine('m_2', 'beta', { online: false });
const SHELL = terminal('t_1', 'shell');
const OLD = terminal('t_2', 'build', { state: 'exited' });
const GRAFANA = app('a_1', 'Grafana', 3000);

const SEARCH: DialogRequest = { kind: 'search' };

function setup(machines: MachineSummary[] = [ALPHA, BETA]) {
  return renderSignedIn(<OpenDialog request={SEARCH} />, {
    api: {
      machines: async () => ({ machines }),
      resources: async (id: string) => list(id, id === 'm_1' ? [SHELL, OLD, GRAFANA] : []),
    },
  });
}

async function ready() {
  const dialog = await screen.findByRole('dialog', { name: 'Search' });
  const box = within(dialog).getByRole('combobox', { name: 'Search' });
  await within(dialog).findByRole('option', { name: /Grafana/ });
  await waitFor(() => expect(within(dialog).queryByText('Reading your machines…')).toBeNull());
  return { dialog, box, listbox: within(dialog).getByRole('listbox') };
}

const names = (listbox: HTMLElement) =>
  within(listbox)
    .getAllByRole('option')
    .map((o) => o.querySelector('span')?.textContent);

beforeEach(() => history.replaceState(null, '', '/apps'));
afterEach(cleanup);

describe('search', () => {
  it('the field has the focus, and lists every terminal, app, machine and page', async () => {
    setup();
    const { box, listbox } = await ready();
    expect(document.activeElement).toBe(box);
    expect(box.getAttribute('aria-controls')).toBe(listbox.id);
    expect(names(listbox)).toEqual([
      'shell',
      'build',
      'Grafana',
      'alpha',
      'beta',
      'Home',
      'Apps',
      'Terminals',
      'Workspace',
      'Machines',
      'Settings & security',
    ]);
    expect(within(listbox).getByRole('group', { name: 'Machines' }).textContent).toContain('offline');
  });

  it('filters as you type, by name or machine', async () => {
    setup();
    const { box, listbox } = await ready();
    fireEvent.change(box, { target: { value: 'graf' } });
    expect(names(listbox)).toEqual(['Grafana']);
    fireEvent.change(box, { target: { value: 'alpha' } });
    expect(names(listbox)).toEqual(['shell', 'build', 'Grafana', 'alpha']);
  });

  it('says when nothing matches', async () => {
    setup();
    const { dialog, box } = await ready();
    fireEvent.change(box, { target: { value: 'zzz' } });
    expect(within(dialog).queryAllByRole('option')).toHaveLength(0);
    expect(within(dialog).getByText('Nothing matches “zzz”.')).toBeTruthy();
    expect(box.getAttribute('aria-activedescendant')).toBeNull();
  });

  it('ArrowDown and ArrowUp move the active option; Enter opens a terminal in the workspace', async () => {
    const { workspace } = setup();
    const { box } = await ready();
    const active = () => document.getElementById(box.getAttribute('aria-activedescendant') ?? '');
    expect(active()?.textContent).toContain('shell');
    expect(active()?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(active()?.textContent).toContain('build');
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    expect(active()?.textContent).toContain('Settings & security');
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(active()?.textContent).toContain('shell');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(workspace.open).toHaveBeenCalledWith('m_1', 'alpha', SHELL);
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(location.pathname).toBe('/workspace'));
  });

  it('a terminal that cannot open goes to its machine', async () => {
    const { workspace } = setup();
    const { box } = await ready();
    fireEvent.change(box, { target: { value: 'build' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(workspace.open).not.toHaveBeenCalled();
    expect(location.pathname).toBe('/machines/m_1');
  });

  it("an offline machine's terminal and app come last, say so, and go to the machine instead of opening", async () => {
    const { workspace } = renderSignedIn(<OpenDialog request={SEARCH} />, {
      api: {
        // beta, offline, listed first.
        machines: async () => ({ machines: [BETA, ALPHA] }),
        resources: async (id: string) =>
          list(id, id === 'm_1' ? [SHELL, GRAFANA] : [terminal('t_9', 'stale'), app('a_9', 'Old', 9000)]),
      },
    });
    const { box, listbox } = await ready();
    expect(names(listbox).slice(0, 4)).toEqual(['shell', 'stale', 'Grafana', 'Old']);
    const stale = within(listbox).getByRole('option', { name: /stale/ });
    expect(stale.textContent).toContain('beta · machine offline');
    expect(within(listbox).getByRole('option', { name: /Old/ }).textContent).toContain(
      'beta · machine offline',
    );
    fireEvent.change(box, { target: { value: 'stale' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(workspace.open).not.toHaveBeenCalled();
    expect(location.pathname).toBe('/machines/m_2');
  });

  it('a click on a machine goes to its page', async () => {
    setup();
    const { listbox } = await ready();
    fireEvent.click(within(listbox).getByRole('option', { name: /beta/ }));
    expect(location.pathname).toBe('/machines/m_2');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('pages are destinations', async () => {
    setup();
    const { box } = await ready();
    fireEvent.change(box, { target: { value: 'settings' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(location.pathname).toBe('/settings');
  });

  it('with no machine, says so and still lists the pages', async () => {
    setup([]);
    const dialog = await screen.findByRole('dialog', { name: 'Search' });
    expect(await within(dialog).findByText(/No terminals, apps or machines yet/)).toBeTruthy();
    expect(within(dialog).getByRole('option', { name: /Home/ })).toBeTruthy();
  });
});
