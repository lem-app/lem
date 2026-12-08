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

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabMeResponse } from '@/api/types';
import { ARM_MS } from '@/lib/arming';
import { ProgramCopy } from '@/runtime/program-copy';
import { Interstitial, StopSharing, TabApp } from './TabApp';
import type { TabShell } from './shell';

const HTML = '<img src=x onerror="window.pwned=1"><b>bold</b>';

const me = (extra: Partial<TabMeResponse> = {}): TabMeResponse => ({
  user_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1',
  machine_id: 'm_alpha',
  resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1',
  kind: 'app',
  upstream: { port: 8080, family: 'v4' },
  resource_label: 'grafana',
  machine_alias: 'nas',
  account_name: 'Account',
  copy: 'off',
  ...extra,
});

/** A press that began on el, then its click (detail 1: a pointer's). */
function press(el: Element) {
  fireEvent.pointerDown(el);
  fireEvent.click(el, { detail: 1 });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('the interstitial (ADR-0014 §6)', () => {
  it('[secure] takes no click before it is armed, and one click once armed', () => {
    const choose = vi.fn();
    render(<Interstitial me={me()} path="/d/1?x=<b>" choose={choose} />);
    const open = screen.getByRole('button', { name: 'Open this page' });
    press(open);
    act(() => vi.advanceTimersByTime(ARM_MS - 1));
    press(open);
    expect(choose).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(ARM_MS));
    // A double click: the first counts, the second began unarmed.
    press(open);
    press(open);
    expect(choose).toHaveBeenCalledTimes(1);
    expect(choose).toHaveBeenCalledWith(true);
  });

  it('[secure] a press held from before the arming, released on the button, does not count', () => {
    const choose = vi.fn();
    render(<Interstitial me={me()} path="/x" choose={choose} />);
    const open = screen.getByRole('button', { name: 'Open this page' });
    fireEvent.pointerDown(open);
    act(() => vi.advanceTimersByTime(ARM_MS * 2));
    fireEvent.click(open, { detail: 1 });
    expect(choose).not.toHaveBeenCalled();
  });

  it('[secure] any press in the page disarms it for the wait again', () => {
    const choose = vi.fn();
    render(<Interstitial me={me()} path="/x" choose={choose} />);
    act(() => vi.advanceTimersByTime(ARM_MS * 2));
    // A press elsewhere, then at once a keyboard click: not yet.
    fireEvent.pointerDown(document.body);
    const open = screen.getByRole('button', { name: 'Open this page' });
    fireEvent.click(open, { detail: 0 });
    expect(choose).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(ARM_MS));
    fireEvent.click(open, { detail: 0 });
    expect(choose).toHaveBeenCalledWith(true);
  });

  it('[secure] shows the path and the name as text, never markup', () => {
    render(
      <Interstitial
        me={me({ resource_label: HTML })}
        path={`/a?q=${encodeURIComponent(HTML)}`}
        choose={vi.fn()}
      />,
    );
    expect(document.querySelector('img')).toBe(null);
    expect(document.querySelector('b')).toBe(null);
    expect(screen.getByTestId('tab-interstitial').textContent).toContain(HTML);
    expect(screen.getByTestId('tab-path').textContent).toBe(`/a?q=${encodeURIComponent(HTML)}`);
  });

  it('Go to the front page chooses no path', () => {
    const choose = vi.fn();
    render(<Interstitial me={me()} path="/x" choose={choose} />);
    act(() => vi.advanceTimersByTime(ARM_MS));
    press(screen.getByRole('button', { name: 'Go to the front page' }));
    expect(choose).toHaveBeenCalledWith(false);
  });
});

describe('Stop sharing (§7.3)', () => {
  it('[secure] takes nothing until armed', () => {
    const stop = vi.fn(async () => {});
    render(<StopSharing who="Bob" stop={stop} />);
    const b = screen.getByRole('button', { name: 'Stop sharing with Bob' });
    press(b);
    expect(stop).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(ARM_MS));
    press(b);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

function fakeConn() {
  return {
    snapshot: { status: 'connecting', path: null, transport: 'auto', reconnectsLeft: 3, detail: '' },
    subscribe: () => () => {},
    start: vi.fn(async () => {}),
    reconnect: vi.fn(),
    focusFrame: vi.fn(),
  };
}

const LIVE = { s: 'live' } as const;

function liveShell(m: TabMeResponse, copy: ProgramCopy | null = null): TabShell {
  return {
    subscribe: () => () => {},
    getScreen: () => LIVE,
    me: m,
    conn: fakeConn(),
    copy,
    presence: null,
    copyOff: vi.fn(),
  } as unknown as TabShell;
}

describe('the bar (§7.1)', () => {
  it('[secure] sets every name as text', () => {
    render(
      <TabApp
        shell={liveShell(
          me({
            resource_label: HTML,
            machine_alias: HTML,
            account_name: HTML,
            share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1',
            role: 'app.user',
            owner_name: HTML,
          }),
        )}
        workspace="https://app.lem.test/workspace"
      />,
    );
    expect(document.querySelector('img')).toBe(null);
    expect(document.querySelector('b')).toBe(null);
    expect(screen.getByTestId('tab-resource').textContent).toBe(HTML);
    expect(screen.getByTestId('tab-machine').textContent).toBe(`${HTML}'s ${HTML} · Can use`);
    expect(screen.getByTestId('tab-account').textContent).toBe(HTML);
  });

  it("marks the owner's own Yours and a share Someone else's", () => {
    render(<TabApp shell={liveShell(me())} workspace="https://app.lem.test/workspace" />);
    expect(screen.getByTestId('tab-yours').textContent).toBe('Yours');
    expect(screen.queryByTestId('guest-marker')).toBe(null);
    cleanup();
    render(
      <TabApp
        shell={liveShell(
          me({
            kind: 'terminal',
            share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1',
            role: 'terminal.viewer',
            owner_name: 'Ann',
          }),
        )}
        workspace="https://app.lem.test/workspace"
      />,
    );
    expect(screen.getByTestId('guest-marker').textContent).toBe("Someone else's terminal");
    expect(screen.getByTestId('tab-machine').textContent).toBe("Ann's nas · View only");
  });

  it('[secure] the Workspaces link opens the dashboard in a new tab, with no opener', () => {
    render(<TabApp shell={liveShell(me())} workspace="https://app.lem.test/workspace" />);
    const a = screen.getByTestId('tab-workspace');
    expect(a.textContent).toBe('Workspaces');
    expect(a.getAttribute('href')).toBe(
      'https://app.lem.test/workspace?m=m_alpha&r=app_01JDX5Q0Z8K3M4N5P6R7S8T9A1',
    );
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('offers Off for this tab on a terminal whose copy is not Off', () => {
    const copy = new ProgramCopy(null, 'u');
    copy.set('m_alpha', 'ask');
    const shell = liveShell(me({ kind: 'terminal', upstream: undefined, copy: 'ask' }), copy);
    render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
    fireEvent.click(screen.getByTestId('tab-copy-off'));
    expect(shell.copyOff).toHaveBeenCalled();
  });
});

describe('program copy pushed to a tab (§9)', () => {
  it('[secure] only ever goes down', () => {
    const copy = new ProgramCopy(null, 'u');
    copy.set('m', 'ask');
    copy.lower('m', 'off');
    expect(copy.mode('m')).toBe('off');
    copy.lower('m', 'ask');
    expect(copy.mode('m')).toBe('off');
    copy.set('m', 'allow');
    copy.lower('m', 'ask');
    expect(copy.mode('m')).toBe('ask');
  });
});
