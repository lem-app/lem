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
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/api/client';
import type { MachineNotice } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import { MachineNotices } from '@/components/MachineNotices';
import { NoticesStore } from '@/lib/notices';
import { renderSignedIn } from '@/test-utils';
import { TopBar } from './TopBar';

const NOTICE: MachineNotice = { seq: 7, kind: 'added', machine_id: 'm_1', alias: 'laptop', at: Date.now() };

function setup(notices: MachineNotice[], ackNotices: (seq: number) => Promise<void> = async () => {}) {
  const api: Partial<Api> = {
    machines: async () => ({ machines: [] }),
    sessions: async () => ({ provider: 'GitHub', sessions: [] }),
    ackNotices,
    me: async () => null,
  };
  const machineNotices = new NoticesStore(api as Api, { notices, more: false });
  return renderSignedIn(
    <>
      <TopBar route={{ name: 'home' }} workspaces={0} />
      <MachineNotices />
    </>,
    { api, lem: { machineNotices } },
  );
}

afterEach(cleanup);

describe('the Security activity button', () => {
  it('says there is something new, with a dot, until the banner is dismissed', async () => {
    const acked: number[] = [];
    setup([NOTICE], async (seq) => void acked.push(seq));
    const button = screen.getByRole('button', { name: 'Security activity, new' });
    expect(button.querySelector('span[aria-hidden="true"]')).not.toBeNull();
    fireEvent.click(within(screen.getByTestId('machine-notices')).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByTestId('machine-notices')).toBeNull());
    expect(acked).toEqual([7]);
    const plain = screen.getByRole('button', { name: 'Security activity' });
    expect(plain).toBe(button);
    expect(plain.querySelector('span[aria-hidden="true"]')).toBeNull();
  });

  it('keeps the dot when the dismissal was not recorded', async () => {
    setup([NOTICE], async () => {
      throw new Error('500');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() =>
      expect(screen.getByTestId('machine-notices').textContent).toContain('Could not dismiss'),
    );
    expect(screen.getByRole('button', { name: 'Security activity, new' })).toBeTruthy();
  });

  it('has no dot without notices, and opens the Security activity dialog', async () => {
    setup([]);
    const button = screen.getByRole('button', { name: 'Security activity' });
    expect(button.querySelector('span[aria-hidden="true"]')).toBeNull();
    // Shown at every width: no class hides it below md.
    expect(button.className).not.toMatch(/max-md:hidden/);
    fireEvent.click(button);
    expect(await screen.findByRole('dialog', { name: 'Security activity' })).toBeTruthy();
  });

  it('has one account menu, its Sign out the only one in the top bar', async () => {
    const { store } = setup([]);
    await waitFor(() => expect(store.getSnapshot().machines.state).toBe('ok'));
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    const account = screen.getAllByRole('button', { name: /^Account menu/ });
    expect(account).toHaveLength(1);
    fireEvent.click(account[0] as HTMLElement);
    expect(screen.getAllByRole('menuitem', { name: 'Sign out' })).toHaveLength(1);
  });
});

describe('the navigation strip (below md)', () => {
  it("scrolls the current page's link into view, sideways only", () => {
    // jsdom lays nothing out: the strip is 0-390 wide, its current link sits
    // at 400-480, and writes to scrollLeft are recorded.
    const rect = (left: number, right: number) => ({
      left,
      right,
      top: 0,
      bottom: 40,
      width: right - left,
      height: 40,
      x: left,
      y: 0,
      toJSON: () => ({}),
    });
    const rects = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.getAttribute('aria-current') === 'page') return rect(400, 480);
      return this.tagName === 'NAV' ? rect(0, 390) : rect(0, 0);
    });
    const writes: number[] = [];
    const before = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollLeft');
    Object.defineProperty(Element.prototype, 'scrollLeft', {
      configurable: true,
      get: () => 0,
      set: (v: number) => void writes.push(v),
    });
    try {
      renderSignedIn(<TopBar route={{ name: 'settings' }} workspaces={0} />, {
        api: { machines: async () => ({ machines: [] }) },
      });
      expect(writes).toEqual([90]);
    } finally {
      rects.mockRestore();
      if (before !== undefined) Object.defineProperty(Element.prototype, 'scrollLeft', before);
      else delete (Element.prototype as { scrollLeft?: number }).scrollLeft;
    }
  });
});

describe('the staging mark', () => {
  const cfg = (staging: boolean): DashboardConfig => ({
    cpOrigin: 'https://staging.lem.test',
    originSuffix: 'staging.lemhosted.test',
    originPort: '',
    build: '0123456789ab',
    providers: [{ slug: 'google', name: 'Google' }],
    installCommand: null,
    site: null,
    staging,
  });
  const api: Partial<Api> = { machines: async () => ({ machines: [] }), me: async () => null };

  it('says Staging on a staging deployment', () => {
    renderSignedIn(<TopBar route={{ name: 'home' }} workspaces={0} />, { api, lem: { cfg: cfg(true) } });
    expect(within(screen.getByRole('banner')).getByText('Staging')).toBeTruthy();
  });

  it('says nothing of the kind in production', () => {
    renderSignedIn(<TopBar route={{ name: 'home' }} workspaces={0} />, { api, lem: { cfg: cfg(false) } });
    expect(screen.queryByText('Staging')).toBeNull();
  });
});
