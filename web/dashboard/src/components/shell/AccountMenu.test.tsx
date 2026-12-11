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

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeApi } from '@/test-notify';
import { renderSignedIn } from '@/test-utils';
import { AccountMenu } from './AccountMenu';

// The browser's notifications, asked for nothing yet (read when the user's
// notifier is first made, in the first render).
const notes = fakeApi('default', []);
beforeAll(() => {
  Object.assign(window, { Notification: notes });
});

afterEach(() => {
  cleanup();
  fireEvent.pointerUp(window);
});

const open = () => {
  fireEvent.click(screen.getByRole('button', { name: /^Account menu/ }));
  return screen.getByRole('menu', { name: 'Account' });
};
const checked = (menu: HTMLElement, role: 'menuitemradio' | 'menuitemcheckbox', name: string) =>
  within(menu).getByRole(role, { name }).getAttribute('aria-checked');

describe('the account menu', () => {
  it('has Settings & security, the pane style, Focus, Notifications and Sign out, in that order', () => {
    renderSignedIn(<AccountMenu view />, { api: {} });
    // The button's name says whose account: the name shown on it.
    expect(screen.getByRole('button', { name: 'Account menu, Ada' })).toBeTruthy();
    const menu = open();
    const items = Array.from(menu.querySelectorAll<HTMLElement>('button[role^="menuitem"]'));
    expect(items.map((i) => [i.getAttribute('role'), i.textContent])).toEqual([
      ['menuitem', 'Settings & security'],
      ['menuitemradio', 'Comfortable'],
      ['menuitemradio', 'Compact'],
      ['menuitemcheckbox', 'Focus'],
      ['menuitemcheckbox', 'Notifications'],
      ['menuitem', 'Sign out'],
    ]);
    expect(within(menu).getByRole('group', { name: 'Pane style' })).toBeTruthy();
    expect(within(menu).getAllByRole('separator')).toHaveLength(3);
    expect(document.activeElement).toBe(items[0]);
  });

  it('switches the pane style and toggles Focus and Notifications, the menu kept open', async () => {
    renderSignedIn(<AccountMenu view />, { api: {} });
    const menu = open();
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'Comfortable' }));
    expect(screen.getByRole('menu')).toBe(menu);
    expect(checked(menu, 'menuitemradio', 'Comfortable')).toBe('true');
    expect(checked(menu, 'menuitemradio', 'Compact')).toBe('false');
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'Compact' }));
    expect(checked(menu, 'menuitemradio', 'Compact')).toBe('true');
    expect(checked(menu, 'menuitemradio', 'Comfortable')).toBe('false');
    expect(checked(menu, 'menuitemcheckbox', 'Focus')).toBe('false');
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: 'Focus' }));
    expect(checked(menu, 'menuitemcheckbox', 'Focus')).toBe('true');
    // Notifications: the browser asked in the click, as the bell did.
    expect(notes.requestPermission).not.toHaveBeenCalled();
    notes.requestPermission = vi.fn(() => {
      Object.assign(notes, { permission: 'granted' });
      return Promise.resolve('granted' as const);
    });
    await act(async () => {
      fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: 'Notifications' }));
      await Promise.resolve();
    });
    expect(notes.requestPermission).toHaveBeenCalledTimes(1);
    expect(checked(menu, 'menuitemcheckbox', 'Notifications')).toBe('true');
    expect(screen.getByRole('menu')).toBe(menu);
  });

  it('[secure] Sign out calls the session’s own sign-out, once, and closes the menu', () => {
    const signOut = vi.fn();
    renderSignedIn(<AccountMenu />, { api: {}, lem: { signOut } });
    const menu = open();
    // Without the view: no pane style, Focus or Notifications.
    expect(within(menu).queryByRole('menuitemradio')).toBeNull();
    expect(within(menu).queryByRole('menuitemcheckbox')).toBeNull();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Sign out' }));
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
