// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MachineSummary } from '@/api/types';
import { app, list, machine, OpenDialog, renderSignedIn, terminal } from '@/test-utils';
import { fakeLock } from '@/test-lock';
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
  it('filters as you type, by name or machine', async () => {
    setup();
    const { box, listbox } = await ready();
    fireEvent.change(box, { target: { value: 'graf' } });
    expect(names(listbox)).toEqual(['Grafana']);
    fireEvent.change(box, { target: { value: 'alpha' } });
    expect(names(listbox)).toEqual(['shell', 'build', 'Grafana', 'alpha']);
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
    expect(active()?.textContent).toBe('AppearanceSettings');
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(active()?.textContent).toContain('shell');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(workspace.open).toHaveBeenCalledWith('m_1', 'alpha', SHELL);
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(location.pathname).toBe('/workspace'));
  });

  it('has each page of Settings that has something, by its name', async () => {
    renderSignedIn(<OpenDialog request={SEARCH} />, {
      api: {
        machines: async () => ({ machines: [ALPHA] }),
        resources: async (id: string) => list(id, [GRAFANA]),
      },
      lem: { lock: fakeLock({ offered: true }) },
    });
    const { box, listbox } = await ready();
    fireEvent.change(box, { target: { value: 'settings' } });
    expect(names(listbox)).toEqual(['Account', 'Security', 'Lock', 'Appearance']);
    fireEvent.change(box, { target: { value: 'lock' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(location.pathname).toBe('/settings/lock');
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
});
