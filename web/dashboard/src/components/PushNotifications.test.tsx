// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pusher, PushState } from '@/runtime/push';
import { ADD_TO_HOME, PushNotifications } from './PushNotifications';

const trust = vi.hoisted(() => ({ endsAt: null as number | null }));
vi.mock('@/app-context', () => ({
  useLem: () => ({ session: { user: { id: 'u_1' } } }),
  useSignInEnd: () => trust.endsAt,
}));

function pusher(state: PushState) {
  const p = {
    state,
    snapshot: () => p.state,
    subscribe: () => () => {},
    turnOn: vi.fn(() => Promise.resolve(p.state)),
    turnOff: vi.fn(() => Promise.resolve()),
  };
  return p;
}

afterEach(cleanup);

describe('Push notifications', () => {
  it('is not there where the browser has no push for Lem', () => {
    const { container } = render(<PushNotifications pusher={pusher('unsupported') as unknown as Pusher} />);
    expect(container.textContent).toBe('');
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('on an iPhone in Safari: one line, and no switch that could not work', () => {
    render(<PushNotifications pusher={pusher('homescreen') as unknown as Pusher} />);
    expect(screen.getByText(ADD_TO_HOME)).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it.each(['off', 'homescreen'] as const)('is not offered in a browser that is not trusted: %s', (state) => {
    trust.endsAt = 1_800_000_000_000;
    const { container } = render(<PushNotifications pusher={pusher(state) as unknown as Pusher} />);
    trust.endsAt = null;
    expect(container.textContent).toBe('');
  });

  it('asks only on a press, and a press on it while on turns it off', () => {
    const off = pusher('off');
    render(<PushNotifications pusher={off as unknown as Pusher} />);
    const sw = screen.getByRole('switch', { name: 'Push notifications' });
    expect(off.turnOn).not.toHaveBeenCalled();
    fireEvent.click(sw);
    expect(off.turnOn).toHaveBeenCalledTimes(1);
    cleanup();
    const on = pusher('on');
    render(<PushNotifications pusher={on as unknown as Pusher} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Push notifications' }));
    expect(on.turnOff).toHaveBeenCalledTimes(1);
    expect(on.turnOn).not.toHaveBeenCalled();
  });

  it('blocked: the switch cannot be pressed', () => {
    render(<PushNotifications pusher={pusher('blocked') as unknown as Pusher} />);
    expect(screen.getByRole('switch', { name: 'Push notifications' }).hasAttribute('disabled')).toBe(true);
  });
});
