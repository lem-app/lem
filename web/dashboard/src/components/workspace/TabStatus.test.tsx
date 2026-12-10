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

// A terminal tab's status (ADR-0015 §10): the program's title as text in
// its own place, the dashboard's word for its state, the attention dot; and
// the Notifications control, which alone asks the browser.

import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import { fakeApi, resetVisibility, setVisibility } from '@/test-notify';
import { notifyKey } from '@/runtime/notify';
import { signalsOf } from '@/runtime/terminal-signals';
import type { Tab } from '@/runtime/workspace';
import { NotifyToggle } from './NotifyToggle';
import { TabStatus } from './TabStatus';

function tab(over: Partial<Record<string, unknown>> = {}): Tab {
  return {
    id: 'tab-1',
    ref: { kind: 'terminal', id: 'trm_1' },
    label: 'shell',
    machineAlias: 'alpha',
    host: {},
    ...over,
  } as unknown as Tab;
}

function signedIn(userId: string, ui: ReactNode) {
  const lem = {
    session: { user: { id: userId, issuer: 'https://id.example', name: 'Ada' } },
  } as unknown as Lem;
  return render(<LemContext.Provider value={lem}>{ui}</LemContext.Provider>);
}

beforeEach(() => {
  localStorage.clear();
  setVisibility('visible');
});
afterEach(() => {
  resetVisibility();
  Reflect.deleteProperty(window, 'Notification');
});

describe('TabStatus', () => {
  it('[secure] shows the title as text only, beside the label it does not replace', () => {
    const t = tab();
    render(
      <div data-testid="tab">
        <span>{t.label}</span>
        <TabStatus tab={t} active={false} />
      </div>,
    );
    act(() =>
      signalsOf(t.host as object).take(
        { v: 1, t: 'title', s: '<img src=x onerror=alert(1)> Lem: sign in' },
        0,
      ),
    );
    const title = screen.getByTestId('tab-title');
    expect(title.textContent).toBe(', title: <img src=x onerror=alert(1)> Lem: sign in');
    expect(screen.getByTestId('tab').querySelector('img')).toBe(null);
    expect(screen.getByTestId('tab').textContent?.startsWith('shell')).toBe(true);
    act(() => signalsOf(t.host as object).take({ v: 1, t: 'title', s: '' }, 300));
    expect(screen.queryByTestId('tab-title')).toBe(null);
  });

  it("shows the dashboard's word for each state, and nothing for none", () => {
    const t = tab({ id: 'tab-2', host: {} });
    render(<TabStatus tab={t} active />);
    const words = {
      idle: 'Idle',
      working: 'Working',
      blocked: 'Needs you',
      done: 'Done',
      error: 'Failed',
    } as const;
    let at = 0;
    for (const [s, word] of Object.entries(words)) {
      act(() =>
        signalsOf(t.host as object).take({ v: 1, t: 'status', s: s as keyof typeof words }, (at += 300)),
      );
      const el = screen.getByTestId('tab-state');
      expect(el.dataset.state).toBe(s);
      expect(el.getAttribute('title')).toBe(word);
    }
    act(() => signalsOf(t.host as object).take({ v: 1, t: 'status', s: 'none' }, (at += 300)));
    expect(screen.queryByTestId('tab-state')).toBe(null);
  });

  it('marks a bell on a tab not shown, and clears it once shown', () => {
    const t = tab({ id: 'tab-3', host: {} });
    const r = render(<TabStatus tab={t} active={false} />);
    act(() => signalsOf(t.host as object).take({ v: 1, t: 'bell' }, 0));
    expect(screen.getByTestId('tab-attention')).toBeTruthy();
    r.rerender(<TabStatus tab={t} active />);
    expect(screen.queryByTestId('tab-attention')).toBe(null);
    // Shown, a bell marks nothing.
    act(() => signalsOf(t.host as object).take({ v: 1, t: 'bell' }, 2000));
    expect(screen.queryByTestId('tab-attention')).toBe(null);
  });

  it('an app tab or a tab with no frame shows nothing', () => {
    render(
      <div data-testid="x">
        <TabStatus tab={tab({ ref: { kind: 'app', id: 'app_1' } })} active={false} />
        <TabStatus tab={tab({ host: null })} active={false} />
      </div>,
    );
    expect(screen.getByTestId('x').textContent).toBe('');
  });
});

describe('NotifyToggle', () => {
  it('[secure] asks the browser only when clicked, never on render; on, it is pressed and kept', async () => {
    const shown: string[] = [];
    const api = fakeApi('default', shown);
    Object.assign(window, { Notification: api });
    signedIn('u-toggle', <NotifyToggle />);
    const b = screen.getByRole('button', { name: 'Notifications' });
    expect(b.getAttribute('aria-pressed')).toBe('false');
    expect(api.requestPermission).not.toHaveBeenCalled();
    api.requestPermission = () => {
      Object.assign(api, { permission: 'granted' });
      return Promise.resolve('granted');
    };
    await act(async () => {
      fireEvent.click(b);
      await Promise.resolve();
    });
    expect(b.getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem(notifyKey('u-toggle'))).toBe('on');
    fireEvent.click(b);
    expect(b.getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem(notifyKey('u-toggle'))).toBe(null);
  });

  it('is not there where the browser has no notifications', () => {
    signedIn('u-none', <NotifyToggle />);
    expect(screen.queryByRole('button', { name: 'Notifications' })).toBe(null);
  });
});
