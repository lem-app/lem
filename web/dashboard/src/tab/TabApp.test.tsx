// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PresenceResponse, ShareRole, TabMeResponse, TabShare } from '@/api/types';
import { ARM_MS } from '@/lib/arming';
import { PresenceStore } from '@/lib/presence-store';
import { GUEST_APP_TEXT } from '@/runtime/connection';
import { ProgramCopy } from '@/runtime/program-copy';
import type { Stop } from '@/lock/keeper';
import { LOOK_KEY, resetLookStore } from '@/runtime/term-look';
import { ConnectionDetails } from '@/components/dialogs/ConnectionDetails';
import type { ResourceConnection } from '@/runtime/connection';
import { Interstitial, LOCK_TEXT, StopSharing, TabApp } from './TabApp';
import { machineName, type Screen, type TabShell } from './shell';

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

/** A pointer's click has detail 1; the keyboard's has 0. */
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

describe('the interstitial', () => {
  it('takes no click before it is armed, and one click once armed', () => {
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

  it('a press held from before the arming, released on the button, does not count', () => {
    const choose = vi.fn();
    render(<Interstitial me={me()} path="/x" choose={choose} />);
    const open = screen.getByRole('button', { name: 'Open this page' });
    fireEvent.pointerDown(open);
    act(() => vi.advanceTimersByTime(ARM_MS * 2));
    fireEvent.click(open, { detail: 1 });
    expect(choose).not.toHaveBeenCalled();
  });

  it('any press in the page disarms it for the wait again', () => {
    const choose = vi.fn();
    render(<Interstitial me={me()} path="/x" choose={choose} />);
    act(() => vi.advanceTimersByTime(ARM_MS * 2));
    fireEvent.pointerDown(document.body);
    const open = screen.getByRole('button', { name: 'Open this page' });
    fireEvent.click(open, { detail: 0 });
    expect(choose).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(ARM_MS));
    fireEvent.click(open, { detail: 0 });
    expect(choose).toHaveBeenCalledWith(true);
  });

  it('shows the path and the name as text, never markup', () => {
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
});

describe('Stop sharing', () => {
  it('takes nothing until armed', () => {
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

type FakeSnap = {
  lock?: Stop;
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
    host: null,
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

async function panel(m: TabMeResponse, store: PresenceStore, shares: readonly TabShare[]) {
  const shell = liveShell(m, null, store, shares);
  render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
  fireEvent.click(screen.getByTestId('tab-presence'));
  return shell;
}

describe('the connection\'s words (never only "Couldn\'t connect" over a blank body)', () => {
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
});

describe('the presence panel', () => {
  it("puts Stop sharing on a line only where the owner's tab names that person's share", async () => {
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

  it('stops only the share tied to the line pressed, named as the CP names its grantee', async () => {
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
    expect(shell.stopSharing, "another line's share was stopped").toHaveBeenCalledTimes(1);
    expect(shell.stopSharing).toHaveBeenCalledWith(carol.id);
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

describe('a limit', () => {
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

describe('the bar', () => {
  it('sets every name as text', () => {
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

  it('marks a share Shared with you, by share_id alone, whatever the names say; the own has no mark', () => {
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
    expect(screen.queryByTestId('tab-shared-mark'), "the user's own was marked shared").toBe(null);
    expect(screen.queryByRole('button', { name: /^Shared with you/ })).toBe(null);
    expect(screen.queryByTestId('guest-marker')).toBe(null);
    expect(screen.queryByTestId('tab-owner')).toBe(null);
    expect(bar()).not.toContain('Yours');
    cleanup();
    // A share named to look like the user's own, its owner unnamed.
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
    expect(
      screen.getByRole('button', { name: 'Shared with you · View only' }).getAttribute('data-testid'),
      'a share was not marked',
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

  it.each([
    ['James', "James's machine"],
    ['Unnamed account', "the owner's machine"],
    [undefined, "the owner's machine"],
  ])("a guest without the machine's name reads whose it is, everywhere (owner %j)", (owner_name, words) => {
    const m = me({
      share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1',
      role: 'app.user',
      owner_name,
      machine_alias: undefined,
    });
    expect(machineName(m), "the browser tab's title").toBe(words);
    render(
      <TabApp
        shell={liveShell(m, null, null, NO_SHARES, fakeConn({ status: 'open', path: 'relay' }))}
        workspace="https://app.lem.test/workspace"
      />,
    );
    expect(screen.getByTestId('tab-machine').textContent).toBe(words);
    press(screen.getByTestId('tab-shared-mark'));
    expect(screen.getByTestId('tab-shared-machine').textContent).toBe(words);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByTestId('tab-more-machine').textContent).toContain(words);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByTestId('tab-status'));
    expect(screen.getByRole('dialog', { name: 'Connection' }).textContent).toContain(`grafana on ${words}`);
  });

  it('the Workspaces link opens the dashboard in a new tab, with no opener', () => {
    render(<TabApp shell={liveShell(me())} workspace="https://app.lem.test/workspace" />);
    const a = screen.getByTestId('tab-workspace');
    expect(a.textContent).toBe('Workspaces');
    expect(a.getAttribute('href')).toBe(
      'https://app.lem.test/workspace?m=m_alpha&r=app_01JDX5Q0Z8K3M4N5P6R7S8T9A1',
    );
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('no Program copy switch where the tab has no program copy to give back', () => {
    const terminal = { kind: 'terminal', upstream: undefined } as const;
    const ws = 'https://app.lem.test/workspace';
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

describe("the bar's Appearance", () => {
  afterEach(() => {
    localStorage.clear();
    resetLookStore();
  });

  it("a terminal's More has it, saved in this tab's own storage; an app's has none", () => {
    const ws = 'https://app.lem.test/workspace';
    render(<TabApp shell={liveShell(me())} workspace={ws} />);
    expect(screen.queryByTestId('tab-more-appearance')).toBeNull();
    cleanup();
    render(<TabApp shell={liveShell(me({ kind: 'terminal', upstream: undefined }))} workspace={ws} />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('button', { name: 'Appearance' }));
    expect(screen.queryByTestId('tab-more-panel')).toBeNull();
    const panel = screen.getByRole('dialog', { name: 'Appearance' });
    fireEvent.change(within(panel).getByLabelText('Theme', { exact: true }), {
      target: { value: 'solarized-light' },
    });
    fireEvent.click(within(panel).getByRole('button', { name: 'Save' }));
    expect(screen.queryByRole('dialog', { name: 'Appearance' })).toBeNull();
    expect(JSON.parse(localStorage.getItem(LOOK_KEY) ?? 'null')).toMatchObject({ theme: 'solarized-light' });
  });
});

describe("the tab's copy question", () => {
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

describe('program copy pushed to a tab', () => {
  it('only ever goes down', () => {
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

describe('a page the bfcache gives back', () => {
  it('covers the live page while it asks, takes the focus from it, and never starts its connection again', async () => {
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
    expect(document.activeElement, 'the page under the cover kept the focus (keys typed reach it)').toBe(
      screen.getByTestId('tab-checking'),
    );
    expect(screen.getByTestId('tab-frame'), 'the frame stays mounted under the cover').toBeTruthy();
    expect(
      screen.getByTestId('tab-frame').closest('[inert]'),
      'the page under the cover takes keys and clicks',
    ).not.toBe(null);
    show({ s: 'live' });
    expect(screen.queryByTestId('tab-checking')).toBe(null);
    expect(screen.getByTestId('tab-frame').closest('[inert]'), 'the page stayed inert').toBe(null);
    await act(async () => {});
    expect(document.activeElement, 'the focus went back where it was').toBe(had);
    expect(shell.conn?.start, 'the connection was started again').toHaveBeenCalledTimes(1);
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

describe("the bar's connection state opens the Workspace's Connection dialog", () => {
  const WS = 'https://app.lem.test/workspace';
  const open = (conn: ReturnType<typeof fakeConn>, m: TabMeResponse = me()) => {
    render(<TabApp shell={liveShell(m, null, null, NO_SHARES, conn)} workspace={WS} />);
    const status = screen.getByTestId('tab-status');
    expect(status.tagName).toBe('BUTTON');
    fireEvent.click(status);
    return screen.getByRole('dialog', { name: 'Connection' });
  };

  it("a guest's tab shows what the guest's Workspace dialog shows, and nothing of the owner's", () => {
    const m = me({ share_id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1', owner_id: OWNER, user_id: BOB });
    const conn = fakeConn({ status: 'open', path: 'relay' });
    const text = open(conn, m).textContent ?? '';
    cleanup();
    // The Workspace's own dialog, for comparison.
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

describe('the keys after the Connection dialog', () => {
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

  it('not when the frame did not have them, nor opened from the keyboard, nor if the user went to a field of the page meanwhile', () => {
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
});

describe("the keys after the whose mark's panel", () => {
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

describe('the keys after More', () => {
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

  it('not when the frame did not have them, nor opened from the keyboard, nor if the user went to a field', () => {
    const { frame, giveKeys, more } = framed();
    press(more());
    fireEvent.keyDown(document, { key: 'Escape' });
    act(() => vi.advanceTimersByTime(10));
    // The press found the keys in the frame, so the detail alone decides.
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

describe('a machine that Lock kept this tab from', () => {
  const down = (lock: Stop) => {
    const conn = fakeConn({ status: 'failed', detail: "This machine's disk is full.", lock });
    const shell = Object.assign(liveShell(me(), null, null, NO_SHARES, conn), {
      open: vi.fn(async () => {}),
    });
    render(<TabApp shell={shell} workspace="https://app.lem.test/workspace" />);
    return shell;
  };

  it('is said without a reason, for the reason is the control plane’s word; one button to the dashboard', () => {
    for (const lock of ['unlock', 'clock', 'stuck', 'refused'] as const) {
      const shell = down(lock);
      const panel = screen.getByTestId('tab-down');
      expect(panel.textContent).toBe(`${LOCK_TEXT.refused}Open again`);
      expect(document.body.innerHTML).not.toContain('disk');
      fireEvent.click(within(panel).getByRole('button', { name: 'Open again' }));
      expect(shell.open).toHaveBeenCalledWith(null, null, { refused: true });
      cleanup();
    }
  });

  it('with its own pass over: says so', () => {
    down('over');
    expect(screen.getByTestId('tab-down').textContent).toBe("This tab's access has ended.Open again");
  });

  it('with another key: says so', () => {
    down('identity');
    expect(screen.getByTestId('tab-down').textContent).toBe(`${LOCK_TEXT.identity}Open again`);
  });
});
