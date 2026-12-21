// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRESS_TIMEOUT_MS, ProviderButtons } from './ProviderButtons';
import type { Provider } from '@/lib/config';

const providers: Provider[] = [
  { slug: 'google', name: 'Google', mark: 'google' },
  { slug: 'github', name: 'GitHub', mark: 'github' },
  { slug: 'corp', name: 'Corp SSO' },
];

// jsdom cannot navigate: the browser's default is stopped after the page has seen the click.
const stopNavigation = (e: Event) => e.preventDefault();

function setup(beforeLeave?: () => Promise<boolean> | null) {
  render(
    <ProviderButtons
      providers={providers}
      hrefFor={(p) => `/auth/login?issuer=${p.slug}`}
      beforeLeave={beforeLeave}
    />,
  );
  return {
    google: screen.getByRole('link', { name: 'Sign in with Google' }),
    github: screen.getByRole('link', { name: 'Sign in with GitHub' }),
    corp: screen.getByRole('link', { name: 'Sign in with Corp SSO' }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  window.addEventListener('click', stopNavigation);
});

afterEach(() => {
  cleanup();
  window.removeEventListener('click', stopNavigation);
  vi.useRealTimers();
});

describe('the sign-in buttons', () => {
  it('are in the configured order, each with its platform mark and the wording the platform asks for', () => {
    const { google, github, corp } = setup();
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual([
      'Sign in with Google',
      'Sign in with GitHub',
      'Sign in with Corp SSO',
    ]);
    expect(google.querySelectorAll('path[fill]').length).toBe(4);
    expect(github.querySelector('path')?.getAttribute('fill')).toBe('#24292f');
    expect(corp.querySelector('path[fill="#24292f"], path[fill="#EA4335"]')).toBeNull();
  });

  it('show the press at once, keep the label, and take no second press', () => {
    const { google, github, corp } = setup();
    const label = github.textContent;
    fireEvent.click(github);
    expect(github.getAttribute('aria-busy')).toBe('true');
    expect(github.textContent).toBe(label);
    for (const a of [google, github, corp]) expect(a.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('Opening GitHub');

    const second = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    window.removeEventListener('click', stopNavigation);
    google.dispatchEvent(second);
    expect(second.defaultPrevented, 'a second press would start a second attempt').toBe(true);
    expect(google.getAttribute('aria-busy')).toBeNull();
    expect(github.getAttribute('aria-busy')).toBe('true');
  });

  it('answer again when the page comes back from the back/forward cache', () => {
    const { github } = setup();
    fireEvent.click(github);
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    });
    expect(github.getAttribute('aria-busy'), 'a fresh load is not a restore').toBe('true');
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    expect(github.getAttribute('aria-busy')).toBeNull();
    expect(github.getAttribute('aria-disabled')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('answer again when the navigation has not happened in time', () => {
    const { github } = setup();
    fireEvent.click(github);
    act(() => vi.advanceTimersByTime(PRESS_TIMEOUT_MS - 1));
    expect(github.getAttribute('aria-busy')).toBe('true');
    act(() => vi.advanceTimersByTime(1));
    expect(github.getAttribute('aria-busy')).toBeNull();
  });

  it('leave the page alone for a press that opens a new tab', () => {
    const { github } = setup();
    fireEvent.click(github, { metaKey: true });
    fireEvent.click(github, { button: 1 });
    expect(github.getAttribute('aria-busy')).toBeNull();
    expect(github.getAttribute('aria-disabled')).toBeNull();
  });

  it('run the work that must finish first for a new-tab press too, then sign in here', async () => {
    const before = vi.fn(() => Promise.resolve(false));
    const { github } = setup(before);
    window.removeEventListener('click', stopNavigation);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true });
    act(() => {
      github.dispatchEvent(click);
    });
    window.addEventListener('click', stopNavigation);
    expect(before).toHaveBeenCalledTimes(1);
    expect(click.defaultPrevented, 'a new tab opened before the work finished').toBe(true);
    expect(github.getAttribute('aria-busy')).toBe('true');
    await act(async () => {});
    expect(github.getAttribute('aria-busy')).toBeNull();
  });

  it('answer Space like a button', () => {
    const { corp } = setup();
    fireEvent.keyDown(corp, { key: ' ' });
    expect(corp.getAttribute('aria-busy')).toBe('true');
  });

  it('wait for work that must finish first, and stay usable if it says to stay', async () => {
    let finish: (go: boolean) => void = () => {};
    const { google } = setup(() => new Promise<boolean>((r) => (finish = r)));
    fireEvent.click(google);
    expect(google.getAttribute('aria-busy')).toBe('true');
    await act(async () => finish(false));
    expect(google.getAttribute('aria-busy')).toBeNull();
  });
});
