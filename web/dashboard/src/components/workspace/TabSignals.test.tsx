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

// A terminal tab's signals (ADR-0015 §10, as proposed): the program's title
// last, in its own style, on the user's own machines only and only while
// the connection is open; the dashboard's word for its state; the attention
// dot; and the Notifications control, which alone asks the browser.

import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LemContext, type Lem } from '@/app-context';
import { fakeApi, fakeClock, resetVisibility, setVisibility } from '@/test-notify';
import { notifyKey } from '@/runtime/notify';
import { signalsOf } from '@/runtime/terminal-signals';
import type { Tab } from '@/runtime/workspace';
import type { TabSnapshot } from './conn';
import { NotifyToggle } from './NotifyToggle';
import { TabMarks, TabTitle, titleDescription, useTabSignals } from './TabSignals';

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

const OPEN = {
  status: 'open',
  path: 'direct',
  transport: 'auto',
  reconnectsLeft: 3,
  detail: '',
} as TabSnapshot;

/** The tab button's parts as TabStrip lays them out. */
function Probe({ t, active = false, conn = OPEN }: { t: Tab; active?: boolean; conn?: TabSnapshot }) {
  const sig = useTabSignals(t, active, conn);
  return (
    <button type="button" data-testid="tab" aria-description={titleDescription(sig.title)}>
      <span data-testid="label">{t.label}</span>
      <span className="text-xs" data-testid="machine">
        {t.machineAlias}
      </span>
      <TabMarks signals={sig} />
      <TabTitle title={sig.title} />
    </button>
  );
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

describe('TabSignals', () => {
  it("[secure] the title: last, after the label and machine, as text in <bdi>, in its own style, out of the button's name", () => {
    const t = tab();
    signalsOf(t.host as object, fakeClock());
    render(<Probe t={t} />);
    act(() =>
      signalsOf(t.host as object, fakeClock()).take({
        v: 1,
        t: 'title',
        s: '<img src=x onerror=alert(1)> Lem',
      }),
    );
    const b = screen.getByTestId('tab');
    const title = screen.getByTestId('term-title');
    expect(title.tagName).toBe('BDI');
    expect(title.textContent).toBe('<img src=x onerror=alert(1)> Lem');
    expect(b.querySelector('img')).toBe(null);
    // Order: label, machine, then the title, the last of all.
    const order = [...b.querySelectorAll('[data-testid]')].map((e) => e.getAttribute('data-testid'));
    expect(order.indexOf('label')).toBeLessThan(order.indexOf('machine'));
    expect(order.indexOf('machine')).toBeLessThan(order.indexOf('term-title-box'));
    expect(b.lastElementChild?.getAttribute('data-testid')).toBe('term-title-box');
    // Its own style, which the machine name does not have; in quotation marks.
    const box = screen.getByTestId('term-title-box');
    expect(box.innerHTML).toContain('italic');
    expect(screen.getByTestId('machine').className).not.toContain('italic');
    expect(box.textContent).toBe('“<img src=x onerror=alert(1)> Lem”');
    // Not in the button's name: hidden, and a description instead.
    expect(box.getAttribute('aria-hidden')).toBe('true');
    expect(b.getAttribute('aria-description')).toBe('Program title: <img src=x onerror=alert(1)> Lem');
  });

  it("[secure] no title on a terminal shared with the user; its state and bell still show, in the dashboard's words", () => {
    const t = tab({ id: 'tab-g', host: {}, guest: { role: 'terminal.viewer', owner: 'Ada' } });
    const s = signalsOf(t.host as object, fakeClock());
    render(<Probe t={t} />);
    act(() => {
      s.take({ v: 1, t: 'title', s: 'owner build' });
      s.take({ v: 1, t: 'status', s: 'blocked' });
      s.take({ v: 1, t: 'bell' });
    });
    expect(screen.queryByTestId('term-title')).toBe(null);
    expect(screen.getByTestId('tab').getAttribute('aria-description')).toBe(null);
    expect(screen.getByTestId('term-state').dataset.state).toBe('blocked');
    expect(screen.getByTestId('term-attention')).toBeTruthy();
  });

  it('[secure] nothing while the connection is not open, and what was said is gone when it is again', () => {
    const t = tab({ id: 'tab-c', host: {} });
    const s = signalsOf(t.host as object, fakeClock());
    const r = render(<Probe t={t} />);
    act(() => {
      s.take({ v: 1, t: 'title', s: 'vim' });
      s.take({ v: 1, t: 'status', s: 'working' });
    });
    expect(screen.getByTestId('term-title').textContent).toBe('vim');
    for (const conn of [
      { ...OPEN, status: 'connecting' },
      { ...OPEN, status: 'failed' },
      { ...OPEN, viewEnd: 'ended' },
      { ...OPEN, revoked: true },
    ] as TabSnapshot[]) {
      r.rerender(<Probe t={t} conn={conn} />);
      expect(screen.queryByTestId('term-title')).toBe(null);
      expect(screen.queryByTestId('term-state')).toBe(null);
      r.rerender(<Probe t={t} />);
      expect(screen.queryByTestId('term-title')).toBe(null);
      expect(screen.queryByTestId('term-state')).toBe(null);
      act(() => s.take({ v: 1, t: 'title', s: 'vim' }));
    }
  });

  it("shows the dashboard's word for each state, and nothing for none", () => {
    const t = tab({ id: 'tab-2', host: {} });
    const c = fakeClock();
    signalsOf(t.host as object, c);
    render(<Probe t={t} active />);
    const words = {
      idle: 'Idle',
      working: 'Working',
      blocked: 'Needs you',
      done: 'Done',
      error: 'Failed',
    } as const;
    for (const [s, word] of Object.entries(words)) {
      act(() => {
        signalsOf(t.host as object, c).take({ v: 1, t: 'status', s: s as keyof typeof words });
        c.advance(300);
      });
      const el = screen.getByTestId('term-state');
      expect(el.dataset.state).toBe(s);
      expect(el.getAttribute('title')).toBe(word);
    }
    act(() => {
      c.advance(1000);
      signalsOf(t.host as object, c).take({ v: 1, t: 'status', s: 'none' });
    });
    expect(screen.queryByTestId('term-state')).toBe(null);
  });

  it('marks a bell on a tab not shown, and clears it once shown', () => {
    const t = tab({ id: 'tab-3', host: {} });
    const c = fakeClock();
    signalsOf(t.host as object, c);
    const r = render(<Probe t={t} />);
    act(() => signalsOf(t.host as object, c).take({ v: 1, t: 'bell' }));
    expect(screen.getByTestId('term-attention')).toBeTruthy();
    r.rerender(<Probe t={t} active />);
    expect(screen.queryByTestId('term-attention')).toBe(null);
    // Shown, a bell marks nothing.
    act(() => signalsOf(t.host as object, c).take({ v: 1, t: 'bell' }));
    expect(screen.queryByTestId('term-attention')).toBe(null);
  });

  it('an app tab or a tab with no frame shows nothing of it', () => {
    render(
      <div data-testid="x">
        <Probe t={tab({ ref: { kind: 'app', id: 'app_1' } })} />
        <Probe t={tab({ host: null })} />
      </div>,
    );
    expect(screen.getByTestId('x').textContent).toBe('shellalphashellalpha');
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
