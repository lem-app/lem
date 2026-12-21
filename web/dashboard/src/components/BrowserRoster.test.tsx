// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import type { Device } from '@/device/device';
import { verifyRoster } from '@/device/roster';
import { account, newPub } from '@/test-device';
import { ZERO65 } from '@/device/codec';
import { BrowserList, ROSTER_COPY, RosterBanner } from './BrowserRoster';

afterEach(cleanup);

function withLem(device: Device, node: React.ReactNode, signOut = () => {}) {
  const lem = { workspace: { device }, signOut } as unknown as Lem;
  return render(<LemContext.Provider value={lem}>{node}</LemContext.Provider>);
}

describe('Settings: Browsers', () => {
  it('lists every browser, this one first and marked; Remove asks once, naming it, then removes it', async () => {
    const { a, b, bid } = await account();
    withLem(a, <BrowserList device={a} />);
    const list = await screen.findByRole('list', { name: 'Browsers' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows.map((r) => within(r).getByTestId('browser-name').textContent)).toEqual([
      'Firefox on Linux',
      'Safari on iPhone',
    ]);
    expect(rows[0]?.textContent).toContain(ROSTER_COPY.thisBrowser);
    expect(rows[1]?.textContent).toContain(bid.fingerprint);
    expect(rows[1]?.textContent).toMatch(/Added just now by Firefox on Linux/);
    fireEvent.click(within(list).getByRole('button', { name: 'Remove Safari on iPhone' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('heading').textContent).toBe('Remove Safari on iPhone');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Safari on iPhone' }));
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1));
    expect((await verifyRoster((await a.current()).entries)).members).toHaveLength(1);
    // The removed browser learns it at its next load.
    expect(await b.sync()).toBe('removed');
  });
});

describe('the roster banner', () => {
  it("another browser's addition shows at next load with who, what and when, and one action: Remove", async () => {
    const { a, b } = await account();
    const c = await newPub();
    await a.addBrowser(c, ZERO65, 'Chrome on macOS');
    await b.sync();
    withLem(b, <RosterBanner />);
    const notice = await screen.findByRole('status', { name: 'Browser added' });
    expect(notice.textContent).toMatch(
      /^Firefox on Linux added the browser Chrome on macOS \([A-Z2-7-]+\) just now\./,
    );
    fireEvent.click(within(notice).getByRole('button', { name: 'Remove' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Chrome on macOS' }));
    await waitFor(() => expect(screen.queryByTestId('roster-notices')).toBeNull());
    expect((await verifyRoster((await b.current()).entries)).members).toHaveLength(2);
    expect(await b.notices()).toEqual([]);
  });

  it('a browser that was removed says so, and offers to forget it', async () => {
    const { a, b, bid } = await account();
    await a.removeBrowser(bid.dk);
    await b.sync();
    const signOut = vi.fn();
    withLem(b, <RosterBanner />, signOut);
    const state = await screen.findByTestId('roster-state');
    expect(state.textContent).toContain(ROSTER_COPY.removed);
    fireEvent.click(within(state).getByRole('button', { name: ROSTER_COPY.forget }));
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Sign out and forget' }),
    );
    await waitFor(() => expect(signOut).toHaveBeenCalled());
  });
});
