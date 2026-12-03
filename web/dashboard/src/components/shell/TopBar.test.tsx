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
import { afterEach, describe, expect, it } from 'vitest';
import type { Api } from '@/api/client';
import type { MachineNotice } from '@/api/types';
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
      <TopBar route={{ name: 'home' }} open={0} />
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

  it('is the only button named exactly Sign out in the top bar', async () => {
    const { store } = setup([]);
    await waitFor(() => expect(store.getSnapshot().machines.state).toBe('ok'));
    expect(screen.getAllByRole('button', { name: 'Sign out' })).toHaveLength(1);
  });
});

describe('the navigation strip (below md)', () => {
  it("scrolls the current page's link into view", () => {
    // jsdom has no scrollIntoView: one that records what it was called on.
    const seen: string[] = [];
    const before = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value(this: Element) {
        seen.push(this.textContent ?? '');
      },
    });
    try {
      renderSignedIn(<TopBar route={{ name: 'settings' }} open={0} />, {
        api: { machines: async () => ({ machines: [] }) },
      });
      expect(seen).toEqual(['Settings']);
    } finally {
      if (before !== undefined) Object.defineProperty(Element.prototype, 'scrollIntoView', before);
      else delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });
});
