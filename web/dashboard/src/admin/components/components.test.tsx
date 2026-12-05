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

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AdminBars, chartLabel, layout } from './AdminBars';
import { ariaSort, DataTable, nextSort, rangeText } from './DataTable';
import { AdminCommand, AdminCommandInline, NO_COMMAND } from './Command';

const bars = [
  { label: '1 Dec', value: 2 },
  { label: '2 Dec', value: 7 },
  { label: '3 Dec', value: 4 },
];
const users = (v: number) => `${v} new ${v === 1 ? 'user' : 'users'}`;

describe('AdminBars', () => {
  it('names the chart with its total and peak', () => {
    expect(chartLabel('New users per day', bars, users)).toBe(
      'New users per day: 13 new users in total, peak 7 new users on 2 Dec',
    );
    expect(chartLabel('New users per day', [], users)).toBe('New users per day: no data');
    expect(chartLabel('Sign-ins', [{ label: '1 Dec', value: 0 }], users)).toBe(
      'Sign-ins: none in this period',
    );
  });

  it('anchors bars to the baseline, the tallest the full height', () => {
    const g = layout([0, 5, 10], 300, 100);
    expect(g.map((b) => b.h)).toEqual([0, 50, 100]);
    expect(g.map((b) => b.y + b.h)).toEqual([100, 100, 100]);
    expect(g[1]?.x).toBe(101);
    expect(g[1]?.w).toBe(98);
  });

  it('is an image with a label, a tooltip on focus, and a table on request', () => {
    render(<AdminBars title="New users per day" bars={bars} format={users} />);
    expect(screen.getByRole('img').getAttribute('aria-label')).toContain('peak 7 new users on 2 Dec');
    fireEvent.focus(screen.getByRole('button', { name: '3 Dec · 4 new users' }));
    expect(screen.getByRole('tooltip').textContent).toBe('3 Dec · 4 new users');
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show table' }));
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getByRole('rowheader', { name: '2 Dec' })).toBeTruthy();
  });
});

describe('DataTable sort state', () => {
  it('flips the order on the sorted column and starts others at their first order', () => {
    expect(nextSort({ key: 'created', order: 'desc' }, 'created')).toEqual({ key: 'created', order: 'asc' });
    expect(nextSort({ key: 'created', order: 'asc' }, 'created')).toEqual({ key: 'created', order: 'desc' });
    expect(nextSort({ key: 'created', order: 'asc' }, 'relay')).toEqual({ key: 'relay', order: 'desc' });
    expect(nextSort(null, 'version', 'asc')).toEqual({ key: 'version', order: 'asc' });
  });

  it('reports aria-sort on sortable headers only', () => {
    const s = { key: 'created', order: 'desc' as const };
    expect(ariaSort(s, 'created')).toBe('descending');
    expect(ariaSort({ ...s, order: 'asc' }, 'created')).toBe('ascending');
    expect(ariaSort(s, 'relay')).toBe('none');
    expect(ariaSort(s, undefined)).toBeUndefined();
  });

  it('writes the range shown', () => {
    expect(rangeText(0, 50, 312)).toBe('1-50 of 312');
    expect(rangeText(300, 12, 312)).toBe('301-312 of 312');
    expect(rangeText(0, 0, 0)).toBe('0 of 0');
  });

  it('asks for the next sort when a header is clicked', () => {
    const asked: unknown[] = [];
    render(
      <DataTable
        caption="Users"
        columns={[
          { key: 'id', header: 'User', cell: (r: { id: string }) => r.id },
          { key: 'created', header: 'Created', sort: 'created', cell: () => '' },
        ]}
        rows={[{ id: 'u_1' }]}
        rowKey={(r) => r.id}
        sort={{ key: 'created', order: 'desc' }}
        onSort={(s) => asked.push(s)}
        empty={null}
      />,
    );
    const header = screen.getByRole('columnheader', { name: /Created/ });
    expect(header.getAttribute('aria-sort')).toBe('descending');
    expect(screen.getByRole('columnheader', { name: 'User' }).getAttribute('aria-sort')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Created/ }));
    expect(asked).toEqual([{ key: 'created', order: 'asc' }]);
  });
});

describe('copyable commands', () => {
  const cmd = "sudo /opt/lem/deploy/bin/lem-admin disallow 'idp' 'https://idp.lem.test' 'alice'";

  it('shows a command to copy', () => {
    render(<AdminCommand command={cmd} />);
    expect(screen.getByText(cmd)).toBeTruthy();
    expect(screen.getByRole('button')).toBeTruthy();
  });

  it('[secure] shows the reason, and nothing to copy, when the control plane sent no command', () => {
    const { unmount } = render(<AdminCommand command="" />);
    expect(screen.getByText(NO_COMMAND)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    unmount();
    render(<AdminCommandInline command="" />);
    expect(screen.getByText(NO_COMMAND)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
