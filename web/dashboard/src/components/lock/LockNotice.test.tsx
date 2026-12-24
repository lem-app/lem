// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { News, PasskeyView } from '@/lock/keeper';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { fakeLock } from '@/test-lock';
import { showLocked } from '@/test-lock-screens';
import { LockNotice, noticeText } from './LockNotice';
import { LockSection } from './LockSection';
import { PasskeyList } from './PasskeyList';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const BRAVE = Uint8Array.from('b539766648854aa6bcebfe52262a439a'.match(/../g) ?? [], (x) => parseInt(x, 16));
const passkey = (n: number, aaguid = new Uint8Array(16)): PasskeyView => ({
  credentialId: new Uint8Array(16).fill(n),
  algorithm: -7,
  publicKey: new Uint8Array(91),
  addedAt: Date.UTC(2026, 11, 23, 12) / 1000,
  aaguid,
  syncable: true,
  state: 'in',
  acceptedBy: [],
  usedHere: false,
  name: '',
  was: '',
});
const news = (n: Partial<News>): News => ({
  what: 'added',
  added: [],
  removed: [],
  passkeys: 3,
  addedAt: null,
  lock: 'l',
  upTo: 'h',
  freed: false,
  ...n,
});
const id = (p: PasskeyView) => encodeBase64Url(p.credentialId);

it('has one sentence for each', () => {
  const [p, q] = [passkey(1), passkey(2)];
  expect(noticeText(news({ added: [p] }))).toBe('Passkey added.');
  expect(noticeText(news({ added: [p, q], addedAt: p.addedAt }))).toBe('2 passkeys added.');
  expect(noticeText(news({ what: 'removed', removed: [p, q] }))).toBe('2 passkeys removed.');
  expect(noticeText(news({ what: 'changed', added: [p], removed: [q] }))).toBe('Passkeys changed.');
  expect(noticeText(news({ what: 'off' }))).toBe('Lock turned off.');
  expect(noticeText(news({ what: 'again' }))).toBe('Lock is on again, with 3 passkeys.');
  expect(noticeText(news({ what: 'again', passkeys: 1 }))).toBe('Lock is on again.');
  expect(noticeText(news({ what: 'count' }))).toBe('Lock has 3 passkeys.');
});

it('is there until a press, asks "Not you?" of what somebody did, and never of a count', async () => {
  const lock = fakeLock({ state: 'open', kept: 'known' });
  const both = (
    <>
      <LockNotice />
      <hr />
      <LockNotice count />
    </>
  );
  await act(async () => void showLocked(both, lock));
  expect(screen.queryByTestId('lock-notice')).toBeNull();
  const count = news({ what: 'count' });
  act(() => lock.show({ news: count }));
  expect(screen.getByTestId('lock-notice').textContent).not.toContain('Not you?');
  expect(screen.getByRole('separator').nextElementSibling).toBe(screen.getByTestId('lock-notice'));
  const off = news({ what: 'off' });
  act(() => lock.show({ news: off }));
  const bar = screen.getByTestId('lock-notice');
  expect(bar.getAttribute('role')).toBe('status');
  expect(screen.getByRole('separator').previousElementSibling).toBe(bar);
  expect(bar.textContent).toContain('Lock turned off. Not you?');
  fireEvent.click(within(bar).getByRole('button', { name: 'Dismiss' }));
  expect(lock.calls.at(-1)).toEqual({ what: 'saw', args: [off] });
  const added = news({ added: [passkey(1)] });
  act(() => lock.show({ news: added }));
  fireEvent.click(screen.getByRole('button', { name: 'Review' }));
  expect(lock.calls.at(-1)).toEqual({ what: 'review', args: [added] });
  expect(location.pathname).toBe('/settings/lock');
});

it('Review of a lock that was turned off counts as seen at the press: Settings may have no page for it', async () => {
  const off = news({ what: 'off' });
  const lock = fakeLock({ state: 'off', kept: 'known', offered: false, news: off });
  await act(async () => void showLocked(<LockNotice />, lock));
  fireEvent.click(screen.getByRole('button', { name: 'Review' }));
  expect(lock.calls.filter((c) => c.what === 'saw')).toEqual([{ what: 'saw', args: [off] }]);
});

it('Review leads to a list where the new one says so and can be removed', async () => {
  const [old, added] = [passkey(1), passkey(2, BRAVE)];
  const lock = fakeLock({ state: 'open', kept: 'known', checked: true, passkeys: [old, added] });
  await act(async () => void showLocked(<PasskeyList />, lock));
  const row = (n: number) =>
    within(screen.getByRole('list', { name: 'Passkeys' })).getAllByRole('listitem')[n];
  expect(screen.queryByText(/Not you\?/)).toBeNull();
  act(() => lock.show({ fresh: [id(added)] }));
  expect(screen.getByText('Not you? Remove it, then check every passkey here.')).toBeTruthy();
  expect(within(row(0) as HTMLElement).queryByText('New')).toBeNull();
  expect(within(row(1) as HTMLElement).getByText('New')).toBeTruthy();
  expect(within(row(1) as HTMLElement).getByRole('button', { name: /^Remove / })).toBeTruthy();
  act(() => lock.show({ passkeys: [old, { ...added, state: 'removed' }] }));
  expect(screen.queryByText(/Not you\?/)).toBeNull();
});

it('Review counts as seen once Lock is on screen in Settings, and not while the passkey is asked for', async () => {
  const added = passkey(2, BRAVE);
  const what = news({ added: [added] });
  const known = { kept: 'known', checked: true, passkeys: [passkey(1), added], news: what } as const;
  const lock = fakeLock({ ...known, state: 'locked' });
  await act(async () => void showLocked(<LockSection />, lock));
  const seen = () => lock.calls.filter((c) => c.what === 'saw');
  act(() => lock.show({ reviewing: what }));
  expect(seen()).toEqual([]);
  act(() => lock.show({ state: 'open', reviewing: null }));
  expect(seen()).toEqual([]);
  act(() => lock.show({ reviewing: what }));
  expect(seen()).toEqual([{ what: 'saw', args: [what, true] }]);
});
