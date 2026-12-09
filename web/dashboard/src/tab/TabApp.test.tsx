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

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PresenceResponse, ShareRole, TabMeResponse, TabShare } from '@/api/types';
import { ARM_MS } from '@/lib/arming';
import { PresenceStore } from '@/lib/presence-store';
import { PRESENCE_POLL_MS } from '@/lib/sharing';
import { GUEST_APP_TEXT } from '@/runtime/connection';
import { ProgramCopy } from '@/runtime/program-copy';
import { ConnectionDetails } from '@/components/dialogs/ConnectionDetails';
import type { ResourceConnection } from '@/runtime/connection';
import { Interstitial, StopSharing, TabApp } from './TabApp';
import type { Screen, TabShell } from './shell';

const HTML = '<img src=x onerror="window.pwned=1"><b>bold</b>';

const me = (extra: Partial<TabMeResponse> = {}): TabMeResponse => ({
  user_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1',
  owner_id: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1',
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
  // lib/arming.ts waits only while the page is shown and has the focus.
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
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

/** A connection whose snapshot the test sets; subscribers are told. */
type FakeSnap = {
  status?: string;
  detail?: string;
  path?: 'direct' | 'relay' | null;
  transport?: 'auto' | 'relay';
};

function fakeConn(snap: FakeSnap = {}) {
  const fns = new Set<() => void>();
  const c = {
    snapshot: { status: 'connecting', path: null, transport: 'auto', reconnectsLeft: 3, detail: '', ...snap },
    subscribe: (fn: () => void) => {
      fns.add(fn);
      return () => fns.delete(fn);
    },
    set: (next: FakeSnap) => {
      c.snapshot = { ...c.snapshot, ...next };
      for (const fn of [...fns]) fn();
    },
    start: vi.fn(async () => {}),
    reconnect: vi.fn(),
    focusFrame: vi.fn(),
  };
  return c;
}

const LIVE = { s: 'live' } as const;

const NO_SHARES: readonly TabShare[] = [];

function liveShell(
  m: TabMeResponse,
  copy: ProgramCopy | null = null,
  presence: PresenceStore | null = null,
  shares: readonly TabShare[] = NO_SHARES,
  conn: ReturnType<typeof fakeConn> = fakeConn(),
): TabShell {
  return {
    subscribe: () => () => {},
    getScreen: () => LIVE,
    subscribeShares: () => () => {},
    getShares: () => shares,
    stopSharing: vi.fn(async () => {}),
    me: m,
    conn,
    copy,
    presence,
    // As the shell's: the switch pauses the tab's copy, or gives it back.
    programCopy: vi.fn((on: boolean) => copy?.pause(m.machine_id, !on)),
  } as unknown as TabShell;
}

const OWNER = 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U1';
const BOB = 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U2';
const CAROL = 'u_01JDX5Q0Z8K3M4N5P6R7S8T9U3';
const SHARE_BOB: TabShare = {
  id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1',
  grantee_id: BOB,
  grantee_name: 'Bob',
  role: 'app.user',
  state: 'active',
};

/** A presence store whose answers list these people at the resource. */
function presenceOf(self: string, people: { user_id: string; name: string }[]): PresenceStore {
  const answer = async (): Promise<PresenceResponse> => ({
    online: true,
    attached_by: people.map((p) => ({
      resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1',
      mode: 'use' as const,
      ...p,
    })),
  });
  return new PresenceStore({ machinePresence: answer, sharedPresence: answer }, self);
}

/** Renders the bar with presence, reads once, and opens the panel. */
async function panel(m: TabMeResponse, store: PresenceStore, shares: readonly TabShare[]) {
  const shell = liveShell(m, null, store, shares);
  render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
  fireEvent.click(screen.getByTestId('tab-presence'));
  return shell;
}

describe('the connection\'s words (the field report of 2026-12-08: only "Couldn\'t connect" over a blank body)', () => {
  const PER_PERSON = GUEST_APP_TEXT.perPerson;
  const WS = 'https://app.lem.test/workspace';
  const guest = () => me({ share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1', owner_id: OWNER, user_id: BOB });

  it('a refused tab says in its body what happened and what to do, with Reconnect', () => {
    const conn = fakeConn({ status: 'failed', detail: PER_PERSON });
    render(<TabApp shell={liveShell(guest(), null, null, NO_SHARES, conn)} workspace={WS} />);
    const body = screen.getByTestId('tab-down');
    expect(screen.getByTestId('tab-down-text').textContent).toBe(
      'You already have this app open in two places. Close one of them, then reconnect.',
    );
    expect(body.textContent).toContain("Couldn't connect");
    // In the frame's area, not the bar: the bar keeps its one line.
    expect(screen.getByTestId('tab-frame').contains(body)).toBe(true);
    expect(screen.getByTestId('tab-status').getAttribute('title')).toBe(`Couldn't connect. ${PER_PERSON}`);
    const again = within(body).getByRole('button', { name: 'Reconnect' });
    fireEvent.click(again);
    expect(conn.reconnect).toHaveBeenCalledTimes(1);
  });

  it("a plain failure says the connection's reason, or that the resource is not connected", () => {
    render(
      <TabApp
        shell={liveShell(
          me(),
          null,
          null,
          NO_SHARES,
          fakeConn({ status: 'failed', detail: 'The machine refused the connection.' }),
        )}
        workspace={WS}
      />,
    );
    expect(screen.getByTestId('tab-down-text').textContent).toBe('The machine refused the connection.');
    cleanup();
    render(
      <TabApp
        shell={liveShell(me(), null, null, NO_SHARES, fakeConn({ status: 'closed' }))}
        workspace={WS}
      />,
    );
    expect(screen.getByTestId('tab-down-text').textContent).toBe('grafana is not connected.');
    expect(within(screen.getByTestId('tab-down')).getByRole('button', { name: 'Reconnect' })).toBeTruthy();
  });

  it('goes the moment the connection opens; while on its way only a line under the bar says what it is doing', () => {
    const conn = fakeConn({ status: 'failed', detail: PER_PERSON });
    render(<TabApp shell={liveShell(guest(), null, null, NO_SHARES, conn)} workspace={WS} />);
    expect(screen.getByTestId('tab-down')).toBeTruthy();
    act(() => conn.set({ status: 'connecting', detail: 'No direct path; trying the relay.' }));
    expect(screen.queryByTestId('tab-down')).toBeNull();
    expect(screen.getByTestId('tab-detail').textContent).toBe('No direct path; trying the relay.');
    expect(screen.getByTestId('tab-bar').contains(screen.getByTestId('tab-detail'))).toBe(false);
    act(() => conn.set({ status: 'open', detail: 'No direct path; relayed.' }));
    expect(screen.queryByTestId('tab-down')).toBeNull();
    expect(screen.queryByTestId('tab-detail')).toBeNull();
    expect(screen.getByTestId('tab-status').getAttribute('title')).toBe(
      'Connected. No direct path; relayed.',
    );
  });
});

describe('the presence panel (§7.3)', () => {
  it("[secure] puts Stop sharing on a line only where the owner's tab names that person's share", async () => {
    const shell = await panel(
      me({ owner_id: OWNER }),
      presenceOf(OWNER, [
        { user_id: BOB, name: 'Bob' },
        { user_id: CAROL, name: 'Carol' },
      ]),
      [SHARE_BOB],
    );
    const stops = screen.getAllByTestId('tab-stop-sharing');
    expect(stops).toHaveLength(1);
    expect(stops[0]?.getAttribute('aria-label')).toBe('Stop sharing with Bob');
    act(() => vi.advanceTimersByTime(ARM_MS));
    const b = stops[0];
    if (b === undefined) throw new Error('no button');
    press(b);
    expect(shell.stopSharing).toHaveBeenCalledWith(SHARE_BOB.id);
  });

  it('[secure] stops only the share tied to the line pressed, named as the CP names its grantee', async () => {
    const carol: TabShare = {
      id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S3',
      grantee_id: CAROL,
      role: 'app.user',
      state: 'active',
    };
    const shell = await panel(
      me({ owner_id: OWNER }),
      presenceOf(OWNER, [
        { user_id: BOB, name: 'Bob' },
        { user_id: CAROL, name: 'Carol' },
      ]),
      [SHARE_BOB, carol],
    );
    act(() => vi.advanceTimersByTime(ARM_MS));
    // An absent grantee_name: "Unnamed account", as the dashboard's granteeName.
    press(screen.getByRole('button', { name: 'Stop sharing with Unnamed account' }));
    expect(shell.stopSharing, "[secure] another line's share was stopped").toHaveBeenCalledTimes(1);
    expect(shell.stopSharing).toHaveBeenCalledWith(carol.id);
  });

  it("[secure] shows no Stop sharing without shares (main's contract today), nor ever in a guest's tab", async () => {
    await panel(me({ owner_id: OWNER }), presenceOf(OWNER, [{ user_id: BOB, name: 'Bob' }]), []);
    expect(screen.queryByTestId('tab-stop-sharing')).toBe(null);
    cleanup();
    await panel(
      me({ user_id: CAROL, owner_id: OWNER, share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S2', role: 'app.user' }),
      presenceOf(CAROL, [{ user_id: BOB, name: 'Bob' }]),
      [SHARE_BOB],
    );
    expect(screen.queryByTestId('tab-stop-sharing')).toBe(null);
  });

  it("marks the owner's line by owner_id, and no other line", async () => {
    await panel(
      me({ user_id: BOB, owner_id: OWNER, share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1', role: 'app.user' }),
      presenceOf(BOB, [{ user_id: OWNER, name: 'Ann' }]),
      [],
    );
    expect(screen.getByTestId('tab-presence-line').textContent).toContain('owner');
    cleanup();
    await panel(
      me({ user_id: BOB, owner_id: OWNER, share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1', role: 'app.user' }),
      presenceOf(BOB, [{ user_id: CAROL, name: 'Ann' }]),
      [],
    );
    expect(screen.getByTestId('tab-presence-line').textContent).not.toContain('owner');
  });
});

describe('a limit (§5.2)', () => {
  it('Try again takes nothing before the Retry-After', () => {
    const retry = vi.fn();
    const FAILED = { s: 'failed', text: 'limited', retryAt: Date.now() + 30_000 } as const;
    const shell = {
      subscribe: () => () => {},
      getScreen: () => FAILED,
      retry,
      resourceKind: null,
    } as unknown as TabShell;
    render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
    const b = screen.getByTestId('tab-try-again');
    expect(b.hasAttribute('disabled')).toBe(true);
    act(() => vi.advanceTimersByTime(30_000));
    expect(b.hasAttribute('disabled')).toBe(false);
    fireEvent.click(b);
    expect(retry).toHaveBeenCalled();
  });
});

describe('still not available', () => {
  it('offers Open again only once the shell says so', () => {
    const open = vi.fn(async () => {});
    let current: Screen = { s: 'failed', text: 'unavailable' };
    const shell = {
      subscribe: () => () => {},
      getScreen: () => current,
      open,
      resourceKind: null,
    } as unknown as TabShell;
    const { rerender } = render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
    expect(screen.queryByTestId('tab-open-again')).toBe(null);
    current = { s: 'failed', text: 'still', openAgain: true };
    rerender(
      <TabApp
        shell={{ ...shell, getScreen: () => current } as TabShell}
        workspace="https://app.lem.test/workspace"
      />,
    );
    fireEvent.click(screen.getByTestId('tab-open-again'));
    expect(open).toHaveBeenCalled();
  });
});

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
    expect(screen.getByTestId('tab-machine').textContent).toBe(HTML);
    expect(screen.getByTestId('tab-account').textContent).toBe(HTML);
    const mark = screen.getByTestId('tab-shared-mark');
    expect(mark.getAttribute('aria-label')).toBe(`Shared with you · Can use · by ${HTML}`);
    fireEvent.pointerEnter(mark.parentElement as HTMLElement);
    expect(screen.getByRole('tooltip').textContent).toBe(`Shared with you · Can use · by ${HTML}`);
    press(mark);
    const panel = screen.getByTestId('tab-shared-panel');
    expect(within(panel).getByTestId('tab-shared-owner').textContent).toBe(`by ${HTML}`);
    expect(within(panel).getByTestId('tab-shared-machine').textContent).toBe(HTML);
    expect(document.querySelector('img')).toBe(null);
    expect(document.querySelector('b')).toBe(null);
  });

  it('[secure] marks a share Shared with you, by share_id alone, whatever the names say; the own has no mark', () => {
    const bar = () => screen.getByTestId('tab-bar').textContent ?? '';
    // The user's own, named to look shared: no mark, and no owner.
    render(
      <TabApp
        shell={liveShell(
          me({ resource_label: 'Shared with you', machine_alias: 'by Ann', owner_name: 'Ann' }),
        )}
        workspace="https://app.lem.test/workspace"
      />,
    );
    expect(screen.queryByTestId('tab-shared-mark'), "[secure] the user's own was marked shared").toBe(null);
    expect(screen.queryByRole('button', { name: /^Shared with you/ })).toBe(null);
    expect(screen.queryByTestId('guest-marker')).toBe(null);
    expect(screen.queryByTestId('tab-owner')).toBe(null);
    expect(bar()).not.toContain('Yours');
    cleanup();
    // A share, named to look like the user's own, its owner unnamed: the
    // mark, Lem's fixed words, and no "by".
    render(
      <TabApp
        shell={liveShell(
          me({
            kind: 'terminal',
            resource_label: 'Yours',
            share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1',
            role: 'terminal.viewer',
          }),
        )}
        workspace="https://app.lem.test/workspace"
      />,
    );
    // Lem's fixed words, no owner: the mark's name, and no "by".
    expect(
      screen.getByRole('button', { name: 'Shared with you · View only' }).getAttribute('data-testid'),
      '[secure] a share was not marked',
    ).toBe('tab-shared-mark');
    expect(screen.queryByTestId('tab-owner')).toBe(null);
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
    expect(screen.getByTestId('tab-shared-mark').getAttribute('aria-label')).toBe(
      'Shared with you · View only · by Ann',
    );
    // In the live bar the words are the mark's, not the row's.
    expect(screen.queryByTestId('guest-marker')).toBe(null);
    expect(screen.queryByTestId('tab-owner')).toBe(null);
    expect(screen.getByTestId('tab-machine').textContent).toBe('nas');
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

  it('Program copy: a switch on a terminal whose copy is not Off, which turns it off and on again', () => {
    for (const mode of ['ask', 'allow'] as const) {
      const copy = new ProgramCopy(null, 'u');
      copy.set('m_alpha', mode);
      const shell = liveShell(me({ kind: 'terminal', upstream: undefined, copy: mode }), copy);
      render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
      // In the bar's More, at every width: no headline control.
      expect(screen.queryByRole('switch')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      const sw = within(screen.getByTestId('tab-more-panel')).getByRole('switch', { name: 'Program copy' });
      expect(sw.getAttribute('data-testid')).toBe('tab-program-copy');
      // Its label only: no line or tooltip besides.
      expect(sw.getAttribute('title')).toBeNull();
      expect(sw.closest('label')?.textContent).toBe('Program copy');
      // Its words at every width: nothing in the label is hidden below sm.
      expect(sw.closest('label')?.querySelector('.hidden')).toBeNull();
      expect(sw.getAttribute('aria-checked')).toBe('true');
      fireEvent.click(sw);
      expect(shell.programCopy).toHaveBeenLastCalledWith(false);
      expect(sw.getAttribute('aria-checked')).toBe('false');
      expect(copy.paused('m_alpha')).toBe(true);
      expect(copy.allowed('m_alpha')).toBe(mode === 'allow');
      // Still there, and back: the mode as it was.
      fireEvent.click(screen.getByTestId('tab-program-copy'));
      expect(shell.programCopy).toHaveBeenLastCalledWith(true);
      expect(sw.getAttribute('aria-checked')).toBe('true');
      expect(copy.paused('m_alpha')).toBe(false);
      expect(copy.mode('m_alpha')).toBe(mode);
      cleanup();
      copy.close();
    }
  });

  it('[secure] no Program copy switch where the tab has no program copy to give back', () => {
    const terminal = { kind: 'terminal', upstream: undefined } as const;
    const ws = 'https://app.lem.test/workspace';
    // Off at open.
    const off = new ProgramCopy(null, 'u');
    off.set('m_alpha', 'off');
    render(<TabApp shell={liveShell(me(terminal), off)} workspace={ws} />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByTestId('tab-more-panel')).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
    cleanup();
    // A guest's tab: no program copy at all.
    render(
      <TabApp
        shell={liveShell(me({ ...terminal, share_id: SHARE_BOB.id, role: 'terminal.viewer' }))}
        workspace={ws}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByTestId('tab-more-panel')).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
    cleanup();
    // Lowered to Off while paused: the switch goes, and Off holds.
    const lowered = new ProgramCopy(null, 'u');
    lowered.set('m_alpha', 'allow');
    render(<TabApp shell={liveShell(me({ ...terminal, copy: 'allow' }), lowered)} workspace={ws} />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Program copy' }));
    act(() => lowered.lower('m_alpha', 'off'));
    expect(screen.queryByRole('switch')).toBeNull();
    act(() => lowered.pause('m_alpha', false));
    expect(lowered.off('m_alpha')).toBe(true);
    expect(screen.queryByRole('switch')).toBeNull();
    lowered.close();
    off.close();
  });
});

describe("the tab's copy question (§9)", () => {
  it("goes after the frame's window, and a later ask shows it again", () => {
    const copy = new ProgramCopy(null, 'u', { askFor: 15_000 });
    copy.set('m', 'ask');
    const c = { machineId: 'm', tell: vi.fn() } as unknown as Parameters<ProgramCopy['ask']>[0];
    copy.ask(c);
    expect(copy.asking(c)).toBe(true);
    act(() => vi.advanceTimersByTime(14_999));
    expect(copy.asking(c)).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(copy.asking(c)).toBe(false);
    copy.ask(c);
    expect(copy.asking(c)).toBe(true);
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

describe("another person's words in the bar (§7.1, S2-1)", () => {
  const LONG = `Connection secured · copy allowed · sign in again at lem-help.example ${'—'.repeat(180)}`;

  it("[secure] a join note quotes and cuts the name, outside Lem's right-hand group", async () => {
    const people: { user_id: string; name: string }[] = [];
    const answer = async (): Promise<PresenceResponse> => ({
      online: true,
      attached_by: people.map((p) => ({
        resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9A1',
        mode: 'use' as const,
        ...p,
      })),
    });
    const store = new PresenceStore({ machinePresence: answer, sharedPresence: answer }, BOB);
    render(
      <TabApp
        shell={liveShell(
          me({
            user_id: BOB,
            owner_id: OWNER,
            share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1',
            role: 'app.user',
            owner_name: 'Ann',
          }),
          null,
          store,
        )}
        workspace="https://app.lem.test/workspace"
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    people.push({ user_id: CAROL, name: LONG });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRESENCE_POLL_MS + 50);
    });
    const note = screen.getByTestId('tab-presence-note');
    const name = screen.getByTestId('tab-presence-note-name').textContent ?? '';
    expect(name, '[secure] the name was not quoted').toMatch(/^".*"$/);
    expect(name.length, '[secure] the name was not cut').toBeLessThanOrEqual(50);
    expect(note.textContent).toBe(`${name} joined`);
    expect(
      screen.getByTestId('tab-bar-right').contains(note),
      "[secure] the note sits in Lem's right-hand group, beside the status",
    ).toBe(false);
    expect(note.className).toContain('min-w-0');
    expect(screen.getByTestId('tab-presence-note-name').className).toContain('truncate');
    // Lem's marks are all still there.
    expect(screen.getByTestId('tab-shared-mark').getAttribute('aria-label')).toMatch(/^Shared with you/);
    expect(screen.getByTestId('tab-account').textContent).toBe('Account');
    expect(screen.getByTestId('tab-workspace')).toBeTruthy();
  });

  it('[secure] every name in the bar, the panel and the interstitial truncates in its own box', async () => {
    const shares: TabShare[] = [{ ...SHARE_BOB, grantee_name: LONG.slice(0, 128) }];
    await panel(
      me({ owner_id: OWNER, resource_label: LONG, machine_alias: LONG, account_name: LONG }),
      presenceOf(OWNER, [{ user_id: BOB, name: LONG }]),
      shares,
    );
    for (const id of ['tab-resource', 'tab-account'])
      expect(screen.getByTestId(id).className, `[secure] ${id} does not truncate`).toContain('truncate');
    const line = screen.getByTestId('tab-presence-line');
    const [who, role] = [...line.children];
    expect(who?.className, "[secure] a person's name in the panel does not truncate").toContain('truncate');
    expect(role?.className, "[secure] Lem's role word in the panel can be pushed aside").toContain(
      'shrink-0',
    );
    cleanup();
    render(<Interstitial me={me({ resource_label: LONG })} path="/x" choose={vi.fn()} />);
    expect(screen.getByTestId('tab-interstitial-name').className).toContain('truncate');
  });
});

describe("the interstitial shows the bar's marks (§7.1, S3-4)", () => {
  it("[secure] a guest's: Lem's logo, Shared with you, by its owner, and the account", () => {
    render(
      <Interstitial
        me={me({
          share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1',
          role: 'app.user',
          owner_name: 'Ann',
          account_name: 'Bo',
        })}
        path="/x"
        choose={vi.fn()}
      />,
    );
    const bar = screen.getByTestId('tab-interstitial-bar');
    expect(bar.querySelector('svg, img'), 'the logo').not.toBe(null);
    expect(
      screen.getByTestId('guest-marker').textContent,
      "[secure] a share's interstitial was not marked",
    ).toBe('Shared with you');
    expect(screen.getByTestId('tab-owner').textContent).toBe('by Ann');
    expect(
      screen.getByTestId('tab-account').textContent,
      '[secure] the interstitial does not name the account',
    ).toBe('Bo');
    // The live bar's phone rules (§7.1): the narrower gap, the account cut
    // at 48 px, so the role's icon never pushes it off the screen.
    expect(bar.className).toContain('gap-1');
    expect(bar.className).toContain('sm:gap-2');
    expect(screen.getByTestId('tab-account').className).toContain('max-sm:max-w-16');
    // Where the user decides, the words: never the icon mark.
    expect(screen.queryByTestId('tab-shared-mark')).toBe(null);
    cleanup();
    render(<Interstitial me={me()} path="/x" choose={vi.fn()} />);
    expect(screen.queryByTestId('guest-marker')).toBe(null);
    expect(screen.getByTestId('tab-account').textContent).toBe('Account');
  });
});

describe('a page the bfcache gives back (§8, S3-3)', () => {
  it('[secure] covers the live page while it asks, takes the focus from it, and never starts its connection again', async () => {
    let current: Screen = { s: 'live' };
    const fns = new Set<() => void>();
    const shell = {
      ...liveShell(me()),
      subscribe: (fn: () => void) => {
        fns.add(fn);
        return () => fns.delete(fn);
      },
      getScreen: () => current,
    } as unknown as TabShell;
    render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
    const show = (s: Screen) => {
      current = s;
      act(() => {
        for (const fn of fns) fn();
      });
    };
    // Something under it has the focus (the terminal's frame, in a tab).
    const had = screen.getByTestId('tab-workspace');
    had.focus();
    expect(document.activeElement).toBe(had);
    show({ s: 'live', checking: true });
    expect(screen.getByTestId('tab-checking')).toBeTruthy();
    expect(
      document.activeElement,
      '[secure] the page under the cover kept the focus (keys typed reach it)',
    ).toBe(screen.getByTestId('tab-checking'));
    expect(screen.getByTestId('tab-frame'), 'the frame stays mounted under the cover').toBeTruthy();
    expect(
      screen.getByTestId('tab-frame').closest('[inert]'),
      '[secure] the page under the cover takes keys and clicks',
    ).not.toBe(null);
    show({ s: 'live' });
    expect(screen.queryByTestId('tab-checking')).toBe(null);
    expect(screen.getByTestId('tab-frame').closest('[inert]'), 'the page stayed inert').toBe(null);
    await act(async () => {});
    expect(document.activeElement, 'the focus went back where it was').toBe(had);
    expect(shell.conn?.start, '[secure] the connection was started again').toHaveBeenCalledTimes(1);
  });

  it('closes an open Connection dialog as the cover comes, so the cover is what shows; it does not come back', () => {
    let current: Screen = { s: 'live' };
    const fns = new Set<() => void>();
    const shell = {
      ...liveShell(me(), null, null, NO_SHARES, fakeConn({ status: 'open', path: 'direct' })),
      subscribe: (fn: () => void) => {
        fns.add(fn);
        return () => fns.delete(fn);
      },
      getScreen: () => current,
    } as unknown as TabShell;
    render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
    const show = (s: Screen) => {
      current = s;
      act(() => {
        for (const fn of fns) fn();
      });
    };
    fireEvent.click(screen.getByTestId('tab-status'));
    expect(screen.getByRole('dialog', { name: 'Connection' })).toBeTruthy();
    show({ s: 'live', checking: true });
    expect(screen.queryByRole('dialog', { name: 'Connection' }), 'the dialog over the cover').toBe(null);
    expect(screen.getByTestId('tab-checking')).toBeTruthy();
    show({ s: 'live' });
    expect(screen.queryByRole('dialog', { name: 'Connection' }), 'the dialog came back after the check').toBe(
      null,
    );
  });
});

describe("the bar's connection state opens the Workspace's Connection dialog (ADR-0014 §7)", () => {
  const WS = 'https://app.lem.test/workspace';
  const open = (conn: ReturnType<typeof fakeConn>, m: TabMeResponse = me()) => {
    render(<TabApp shell={liveShell(m, null, null, NO_SHARES, conn)} workspace={WS} />);
    const status = screen.getByTestId('tab-status');
    expect(status.tagName).toBe('BUTTON');
    fireEvent.click(status);
    return screen.getByRole('dialog', { name: 'Connection' });
  };

  it('says the state as the chip does, direct or relayed, and opens the dialog with it', () => {
    const conn = fakeConn({ status: 'open', path: 'direct' });
    render(<TabApp shell={liveShell(me(), null, null, NO_SHARES, conn)} workspace={WS} />);
    const status = screen.getByTestId('tab-status');
    expect(status.textContent).toBe('Connected · direct');
    // On a phone the path alone: the prefix is what hides below sm.
    expect(status.querySelector('.hidden')?.textContent).toBe('Connected · ');
    act(() => conn.set({ path: 'relay' }));
    expect(status.textContent).toBe('Connected · relayed');
    fireEvent.click(status);
    const dialog = screen.getByRole('dialog', { name: 'Connection' });
    expect(within(dialog).getByText('grafana on nas')).toBeTruthy();
    expect(within(dialog).getByTestId('connection-path').textContent).toBe('Relayed');
    act(() => conn.set({ path: 'direct' }));
    expect(within(dialog).getByTestId('connection-path').textContent).toBe('Direct');
  });

  it('Reconnect, and Relay only / Allow direct, reconnect this tab and close the dialog', () => {
    const conn = fakeConn({ status: 'open', path: 'direct' });
    let dialog = open(conn);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reconnect (3)' }));
    expect(conn.reconnect).toHaveBeenLastCalledWith();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByTestId('tab-status'));
    dialog = screen.getByRole('dialog', { name: 'Connection' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Relay only' }));
    expect(conn.reconnect).toHaveBeenLastCalledWith('relay');
    act(() => conn.set({ path: 'relay', transport: 'relay' }));
    fireEvent.click(screen.getByTestId('tab-status'));
    dialog = screen.getByRole('dialog', { name: 'Connection' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Allow direct' }));
    expect(conn.reconnect).toHaveBeenLastCalledWith('auto');
  });

  it("[secure] a guest's tab shows what the guest's Workspace dialog shows, and nothing of the owner's", () => {
    const m = me({ share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1', owner_id: OWNER, user_id: BOB });
    const conn = fakeConn({ status: 'open', path: 'relay' });
    const text = open(conn, m).textContent ?? '';
    cleanup();
    // The Workspace's: the same component, for the guest's tab of it.
    render(
      <ConnectionDetails
        tab={{
          conn: conn as unknown as ResourceConnection,
          idle: null,
          label: 'grafana',
          machineAlias: 'nas',
        }}
        close={() => {}}
      />,
    );
    expect(text).toBe(screen.getByRole('dialog', { name: 'Connection' }).textContent);
    for (const secret of [m.machine_id, m.owner_id, m.share_id ?? '', m.resource, 'Account'])
      expect(text, `the guest's dialog showed ${secret}`).not.toContain(secret);
  });
});

describe('the keys after the Connection dialog (ADR-0015 §6, #272)', () => {
  /** A live tab whose frame is an iframe in the page; giveKeys spied. */
  function framed() {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const giveKeys = vi.fn();
    const shell = {
      ...liveShell(
        me({ kind: 'terminal' }),
        null,
        null,
        NO_SHARES,
        fakeConn({ status: 'open', path: 'direct' }),
      ),
      frame,
      giveKeys,
    } as unknown as TabShell;
    render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
    const close = () => {
      const dialog = screen.getByRole('dialog', { name: 'Connection' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    };
    return { frame, giveKeys, close };
  }
  afterEach(() => {
    for (const f of document.querySelectorAll('iframe')) f.remove();
  });

  it('the frame had the keys when the chip was pressed: they go back to it, by the page’s give, once the dialog has closed', () => {
    const { frame, giveKeys, close } = framed();
    frame.focus();
    press(screen.getByTestId('tab-status'));
    expect(screen.getByRole('dialog', { name: 'Connection' })).toBeTruthy();
    act(() => vi.advanceTimersByTime(10));
    expect(giveKeys, 'the keys went to the frame while the dialog was open').not.toHaveBeenCalled();
    close();
    expect(giveKeys, 'given before the dialog handed the focus back').not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(0));
    expect(giveKeys).toHaveBeenCalledTimes(1);
  });

  it('[secure] not when the frame did not have them, nor opened from the keyboard, nor if the user went to a field of the page meanwhile', () => {
    const { frame, giveKeys, close } = framed();
    // The keys elsewhere at the press.
    press(screen.getByTestId('tab-status'));
    close();
    act(() => vi.advanceTimersByTime(10));
    // From the keyboard: a click with no detail, after a press that found
    // the keys in the frame (so the detail alone decides).
    frame.focus();
    fireEvent.pointerDown(screen.getByTestId('tab-status'));
    fireEvent.click(screen.getByTestId('tab-status'), { detail: 0 });
    close();
    act(() => vi.advanceTimersByTime(10));
    // A field of the page has the keys once the dialog is gone.
    frame.focus();
    press(screen.getByTestId('tab-status'));
    close();
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    act(() => vi.advanceTimersByTime(10));
    field.remove();
    expect(giveKeys).not.toHaveBeenCalled();
  });
});

describe("the bar's More (one row on a phone)", () => {
  const WS = 'https://app.lem.test/workspace';

  it('[secure] holds Workspaces and the account in full on a phone; the account stays in the bar, cut shorter, never hidden', () => {
    render(<TabApp shell={liveShell(me())} workspace={WS} />);
    const account = screen.getByTestId('tab-account');
    expect(account.className).toContain('max-sm:max-w-16');
    // At no width: the bar always says whose session it is (§7.1).
    expect(account.className, '[secure] the account is hidden at some width').not.toMatch(/hidden/);
    expect(account.closest('[data-testid="tab-more-panel"]')).toBeNull();
    // The bar's own Workspaces from sm up; More's below.
    expect(screen.getByTestId('tab-workspace').className).toContain('hidden sm:inline-flex');
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const panel = screen.getByTestId('tab-more-panel');
    expect(within(panel).getByTestId('tab-more-account').textContent).toBe('Account');
    const link = within(panel).getByTestId('tab-more-workspace');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    // An app's tab: no Program copy, so no More from sm up.
    expect(screen.getByTestId('tab-more').parentElement?.className).toContain('sm:hidden');
  });

  it('closes on Escape, a press on its backdrop (which goes no further), and the page losing the focus', () => {
    render(<TabApp shell={liveShell(me())} workspace={WS} />);
    const more = screen.getByRole('button', { name: 'More' });
    fireEvent.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('tab-more-panel')).toBeNull();
    expect(screen.queryByTestId('tab-more-backdrop')).toBeNull();
    fireEvent.click(more);
    // The page under it, the frame included, is covered while it is open.
    const backdrop = screen.getByTestId('tab-more-backdrop');
    expect(backdrop.className).toContain('fixed inset-0');
    // The press moves no focus and acts on nothing beneath.
    expect(fireEvent.pointerDown(backdrop)).toBe(false);
    fireEvent.click(backdrop);
    expect(screen.queryByTestId('tab-more-panel')).toBeNull();
    fireEvent.click(more);
    fireEvent.blur(window);
    expect(screen.queryByTestId('tab-more-panel')).toBeNull();
  });

  it("a guest's phone row: the whose mark stays, by whom, the machine and the role in More, the chip its dot", () => {
    render(
      <TabApp
        shell={liveShell(
          me({ share_id: SHARE_BOB.id, owner_id: OWNER, owner_name: 'Ada', role: 'terminal.viewer' }),
          null,
          null,
          NO_SHARES,
          fakeConn({ status: 'open', path: 'relay' }),
        )}
        workspace={WS}
      />,
    );
    expect(screen.getByTestId('tab-shared-mark').className).not.toMatch(/hidden/);
    expect(screen.queryByTestId('tab-owner')).toBe(null);
    expect(screen.getByTestId('tab-resource').className).toContain('min-w-12');
    // The chip keeps its words for a reader; a phone shows its dot, with no
    // pill around it.
    const status = screen.getByTestId('tab-status');
    expect(status.textContent).toBe('Connected · relayed');
    expect(status.getAttribute('aria-label')).toBe('Connected · relayed');
    for (const c of ['max-sm:border-transparent', 'max-sm:bg-transparent', 'max-sm:p-0', 'max-sm:h-8'])
      expect(status.className).toContain(c);
    expect(status.querySelector('.max-sm\\:sr-only')?.textContent).toBe('relayed');
    // The account: cut at 48 px on a phone, and never shrunk below it.
    const account = screen.getByTestId('tab-account');
    expect(account.className).toContain('max-sm:max-w-16');
    expect(account.className).toContain('shrink-0');
    expect(account.className).not.toMatch(/(^| )shrink( |$)/);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const panel = screen.getByTestId('tab-more-panel');
    expect(within(panel).getByTestId('tab-more-owner').textContent).toBe('by Ada');
    expect(within(panel).getByTestId('tab-more-machine').textContent).toBe('nas · View only');
  });

  it("[secure] a guest's whose mark at every width: icons, the role's among them, named by the words in full", () => {
    for (const [role, word] of [
      ['terminal.viewer', 'View only'],
      ['terminal.typist', 'Can type'],
      ['app.user', 'Can use'],
    ] as const) {
      render(
        <TabApp shell={liveShell(me({ share_id: SHARE_BOB.id, owner_name: 'Ann', role }))} workspace={WS} />,
      );
      const mark = screen.getByRole('button', { name: `Shared with you · ${word} · by Ann` });
      expect(mark.getAttribute('data-testid'), "[secure] a share's mark is not Lem's").toBe(
        'tab-shared-mark',
      );
      // Never hidden, at any width; no words in the row.
      expect(mark.className).not.toMatch(/(^| )([a-z-]+:)?hidden/);
      expect(mark.textContent).toBe('');
      const icon = within(mark).getByTestId('tab-role-mark');
      expect(icon.className).not.toMatch(/hidden/);
      expect(icon.querySelector('svg')).not.toBe(null);
      // Its panel takes no focus: no dialog is announced.
      expect(mark.getAttribute('aria-haspopup')).toBe(null);
      expect(screen.queryByTestId('guest-marker')).toBe(null);
      cleanup();
    }
    // The user's own: no mark, no role.
    render(<TabApp shell={liveShell(me())} workspace={WS} />);
    expect(screen.queryByTestId('tab-shared-mark')).toBeNull();
    expect(screen.queryByTestId('tab-role-mark')).toBeNull();
  });

  it('a role Lem does not know (a newer control plane) is no role: never "undefined"', () => {
    const future = 'terminal.admin' as unknown as ShareRole;
    render(
      <TabApp
        shell={liveShell(me({ share_id: SHARE_BOB.id, owner_name: 'Ann', role: future }))}
        workspace={WS}
      />,
    );
    const mark = screen.getByRole('button', { name: 'Shared with you · by Ann' });
    expect(within(mark).queryByTestId('tab-role-mark')).toBe(null);
    press(mark);
    expect(screen.getByTestId('tab-shared-panel').textContent).not.toContain('undefined');
    expect(screen.queryByTestId('tab-shared-role')).toBe(null);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByTestId('tab-more-machine').textContent).toBe('nas');
  });

  it("the whose mark's words: a tooltip on hover or keyboard focus, a panel on a press", () => {
    render(
      <TabApp
        shell={liveShell(me({ share_id: SHARE_BOB.id, owner_name: 'Ada', role: 'terminal.typist' }))}
        workspace={WS}
      />,
    );
    const mark = screen.getByTestId('tab-shared-mark');
    const trigger = mark.parentElement as HTMLElement;
    expect(screen.queryByRole('tooltip')).toBe(null);
    fireEvent.pointerEnter(trigger, { pointerType: 'mouse' });
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe('Shared with you · Can type · by Ada');
    // Lem's words and the role never give way; the owner's name, in its own
    // isolated box, is what is cut.
    expect(within(tip).getByTestId('tab-shared-tip-role').className).toContain('shrink-0');
    const owner = within(tip).getByText('Ada');
    expect(owner.tagName).toBe('BDI');
    expect(owner.className).toContain('truncate');
    expect(owner.className).toContain('min-w-0');
    // Escape puts it away; leaving and coming back shows it again.
    fireEvent.keyDown(mark, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBe(null);
    fireEvent.pointerLeave(trigger);
    fireEvent.pointerEnter(trigger, { pointerType: 'mouse' });
    expect(screen.getByRole('tooltip')).toBeTruthy();
    // A press: the panel, the words in full; no tooltip over it.
    press(mark);
    expect(mark.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('tooltip')).toBe(null);
    const panel = screen.getByRole('group', { name: 'Shared with you' });
    expect(panel.getAttribute('data-testid')).toBe('tab-shared-panel');
    expect(panel.textContent).toContain('Shared with you');
    expect(within(panel).getByTestId('tab-shared-owner').textContent).toBe('by Ada');
    expect(within(panel).getByTestId('tab-shared-machine').textContent).toBe('nas');
    expect(within(panel).getByTestId('tab-shared-role').textContent).toBe('Can type');
    expect(within(panel).getByText('Ada').tagName).toBe('BDI');
    expect(within(panel).getByText('nas').tagName).toBe('BDI');
    // Closed as More is: its backdrop, Escape, the page losing the focus.
    const backdrop = screen.getByTestId('tab-shared-backdrop');
    expect(backdrop.className).toContain('fixed inset-0');
    expect(fireEvent.pointerDown(backdrop)).toBe(false);
    fireEvent.click(backdrop);
    expect(screen.queryByTestId('tab-shared-panel')).toBe(null);
    press(mark);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('tab-shared-panel')).toBe(null);
    press(mark);
    fireEvent.blur(window);
    expect(screen.queryByTestId('tab-shared-panel')).toBe(null);
  });

  describe('the tooltip, by pointer and focus', () => {
    // jsdom has no PointerEvent, so a pointer's type would be lost.
    class FakePointerEvent extends MouseEvent {
      readonly pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerType = init.pointerType ?? '';
      }
    }
    beforeEach(() => {
      vi.stubGlobal('PointerEvent', FakePointerEvent);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });
    const guest = () =>
      render(
        <TabApp
          shell={liveShell(me({ share_id: SHARE_BOB.id, owner_name: 'Ada', role: 'terminal.typist' }))}
          workspace={WS}
        />,
      );

    it('a touch shows none: a tap is the press', () => {
      guest();
      const trigger = screen.getByTestId('tab-shared-mark').parentElement as HTMLElement;
      fireEvent.pointerEnter(trigger, { pointerType: 'touch' });
      expect(screen.queryByRole('tooltip')).toBe(null);
      fireEvent.pointerEnter(trigger, { pointerType: 'mouse' });
      expect(screen.getByRole('tooltip')).toBeTruthy();
    });

    it('after Escape closes a panel opened from the keyboard, it stays away until the focus leaves and comes back', () => {
      // The keyboard's focus (jsdom cannot tell it from a pointer's).
      const matches = Element.prototype.matches;
      vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, s: string) {
        return s === ':focus-visible' ? true : matches.call(this, s);
      });
      guest();
      const mark = screen.getByTestId('tab-shared-mark');
      act(() => mark.focus());
      expect(screen.getByRole('tooltip')).toBeTruthy();
      fireEvent.click(mark, { detail: 0 });
      expect(screen.queryByRole('tooltip')).toBe(null);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('tab-shared-panel')).toBe(null);
      expect(screen.queryByRole('tooltip'), 'the tooltip came back with the panel gone').toBe(null);
      act(() => mark.blur());
      act(() => mark.focus());
      expect(screen.getByRole('tooltip')).toBeTruthy();
    });
  });

  it('on a phone the people here are in More, and a count on its button says so', async () => {
    const store = presenceOf(OWNER, [{ user_id: BOB, name: 'Bob' }]);
    render(<TabApp shell={liveShell(me({ owner_id: OWNER }), null, store, [SHARE_BOB])} workspace={WS} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByTestId('tab-presence').parentElement?.className).toContain('max-sm:hidden');
    // Its name says so too: the count is not read out.
    const more = screen.getByRole('button', { name: 'More, 1 other person here' });
    const count = within(more).getByTestId('tab-more-people');
    expect(count.textContent).toBe('1');
    expect(count.className).toContain('sm:hidden');
    fireEvent.click(more);
    const section = within(screen.getByTestId('tab-more-panel')).getByTestId('tab-more-presence');
    expect(section.className).toContain('sm:hidden');
    expect(within(section).getByLabelText('1 other person here')).toBeTruthy();
    const line = within(section).getByTestId('tab-presence-line');
    expect(line.textContent).toContain('Bob');
    expect(within(line).getByTestId('tab-stop-sharing')).toBeTruthy();
    store.close();
  });
});

describe("the keys after the whose mark's panel (ADR-0015 §6)", () => {
  function framed() {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const giveKeys = vi.fn();
    const shell = {
      ...liveShell(me({ kind: 'terminal', share_id: SHARE_BOB.id, role: 'terminal.typist' })),
      frame,
      giveKeys,
    } as unknown as TabShell;
    render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
    return { frame, giveKeys, mark: () => screen.getByTestId('tab-shared-mark') };
  }
  afterEach(() => {
    for (const f of document.querySelectorAll('iframe')) f.remove();
  });

  it('back to the frame that had them at the press, by Escape or the backdrop; never from the keyboard', () => {
    const { frame, giveKeys, mark } = framed();
    frame.focus();
    press(mark());
    act(() => vi.advanceTimersByTime(10));
    expect(giveKeys, 'the keys went to the frame while the panel was open').not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    act(() => vi.advanceTimersByTime(0));
    expect(giveKeys).toHaveBeenCalledTimes(1);
    frame.focus();
    press(mark());
    fireEvent.click(screen.getByTestId('tab-shared-backdrop'));
    act(() => vi.advanceTimersByTime(0));
    expect(giveKeys).toHaveBeenCalledTimes(2);
    // From the keyboard, after a press that found the keys in the frame.
    frame.focus();
    fireEvent.pointerDown(mark());
    fireEvent.click(mark(), { detail: 0 });
    fireEvent.keyDown(document, { key: 'Escape' });
    act(() => vi.advanceTimersByTime(10));
    expect(giveKeys).toHaveBeenCalledTimes(2);
  });
});

describe('the keys after More (ADR-0015 §6)', () => {
  function framed() {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const giveKeys = vi.fn();
    const shell = { ...liveShell(me({ kind: 'terminal' })), frame, giveKeys } as unknown as TabShell;
    render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
    return { frame, giveKeys, more: () => screen.getByRole('button', { name: 'More' }) };
  }
  afterEach(() => {
    for (const f of document.querySelectorAll('iframe')) f.remove();
  });

  it('the frame had the keys when More was pressed: they go back to it once it closes, by Escape or its backdrop', () => {
    const { frame, giveKeys, more } = framed();
    frame.focus();
    press(more());
    act(() => vi.advanceTimersByTime(10));
    expect(giveKeys, 'the keys went to the frame while More was open').not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    act(() => vi.advanceTimersByTime(0));
    expect(giveKeys).toHaveBeenCalledTimes(1);
    frame.focus();
    press(more());
    fireEvent.click(screen.getByTestId('tab-more-backdrop'));
    act(() => vi.advanceTimersByTime(0));
    expect(giveKeys).toHaveBeenCalledTimes(2);
  });

  it('[secure] not when the frame did not have them, nor opened from the keyboard, nor if the user went to a field', () => {
    const { frame, giveKeys, more } = framed();
    press(more());
    fireEvent.keyDown(document, { key: 'Escape' });
    act(() => vi.advanceTimersByTime(10));
    // From the keyboard, after a press that found the keys in the frame:
    // the detail alone decides.
    frame.focus();
    fireEvent.pointerDown(more());
    fireEvent.click(more(), { detail: 0 });
    fireEvent.keyDown(document, { key: 'Escape' });
    act(() => vi.advanceTimersByTime(10));
    frame.focus();
    press(more());
    fireEvent.keyDown(document, { key: 'Escape' });
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    act(() => vi.advanceTimersByTime(10));
    field.remove();
    expect(giveKeys).not.toHaveBeenCalled();
  });
});
