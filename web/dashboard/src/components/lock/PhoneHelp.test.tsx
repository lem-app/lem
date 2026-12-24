// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhoneHelp } from './PhoneHelp';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const browser = (capabilities: unknown, chromium = false) => {
  vi.stubGlobal('PublicKeyCredential', { getClientCapabilities: capabilities });
  if (chromium)
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator) as object, { userAgentData: {} }));
};
const text = async () => (await screen.findByTestId('phone-help')).textContent;

describe('help with a passkey on a phone', () => {
  it.each([
    ['says it can', async () => ({ hybridTransport: true })],
    ['says nothing of phones', async () => ({})],
    ['cannot say', undefined],
    ['fails to say', () => Promise.reject(new Error('no'))],
  ])('three steps where the browser %s', async (_, capabilities) => {
    browser(capabilities);
    render(<PhoneHelp />);
    expect(await text()).toContain('Bluetooth');
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(await text()).toContain('If you are asked where, choose the phone or tablet.');
  });

  it('where the browser has it not built in: another browser, at this very address', async () => {
    browser(async () => ({ hybridTransport: false }));
    render(<PhoneHelp />);
    expect(await text()).toContain(`Open ${window.location.host} in Chrome or Edge`);
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });

  it('where Chromium finds no Bluetooth: not sent to the browser they are in', async () => {
    browser(async () => ({ hybridTransport: false }), true);
    render(<PhoneHelp />);
    expect(await text()).toContain('finds none here');
    expect(await text()).not.toContain('Chrome');
  });

  it('comes into a region that was there before it, or a screen reader would not tell of it', async () => {
    browser(async () => ({ hybridTransport: true }));
    render(<PhoneHelp />);
    const region = screen.getByRole('status');
    expect(region.textContent).toBe('');
    await text();
    expect(screen.getByRole('status')).toBe(region);
  });

  it('holds no control: the card has the one button', async () => {
    browser(async () => ({ hybridTransport: true }));
    render(<PhoneHelp />);
    await text();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });
});
