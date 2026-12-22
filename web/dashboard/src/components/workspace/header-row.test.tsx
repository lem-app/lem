// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The pane's one header row: what it shows of a coding agent, in the dashboard's own words, and on
// a phone the way to the other terminals.

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBar } from '@/api/types';
import { fakeClock } from '@/test-notify';
import { signalsOf } from '@/runtime/terminal-signals';
import type { Tab } from '@/runtime/workspace';
import { TestPaneHeader, renderSignedIn } from '@/test-utils';
import { needsUser } from './phone-row';

const OPEN = { status: 'open', path: 'direct', transport: 'auto', reconnectsLeft: 3, detail: '' };

const GUEST = {
  shareId: 'shr_1',
  role: 'terminal.viewer',
  ownerId: 'u_2',
  ownerName: 'Ada',
  ownerProvider: 'Google',
};

function term(id: string, over: Record<string, unknown> = {}) {
  let bar: AgentBar | null = null;
  const told = new Set<() => void>();
  let conn: Record<string, unknown> = OPEN;
  const heard = new Set<() => void>();
  const host = {
    agent: () => bar,
    onAgent: (fn: () => void) => {
      told.add(fn);
      return () => void told.delete(fn);
    },
    agentLayout: vi.fn(),
  };
  const tab = {
    id,
    ref: { kind: 'terminal', id: `trm_${id}` },
    label: id,
    machineId: 'm_1',
    machineAlias: 'alpha',
    host,
    conn: {
      get snapshot() {
        return conn;
      },
      subscribe: (fn: () => void) => {
        heard.add(fn);
        return () => void heard.delete(fn);
      },
    },
    ...over,
  } as unknown as Tab;
  return {
    tab,
    host,
    say: (b: AgentBar | null) =>
      act(() => {
        bar = b;
        told.forEach((fn) => fn());
      }),
    link: (more: Record<string, unknown>) =>
      act(() => {
        conn = { ...OPEN, ...more };
        heard.forEach((fn) => fn());
      }),
    signals: signalsOf(host, fakeClock()),
  };
}

const show = (tab: Tab, more: Omit<ComponentProps<typeof TestPaneHeader>, 'tab'> = {}) =>
  renderSignedIn(<TestPaneHeader tab={tab} {...more} />, {
    api: { machines: async () => ({ machines: [] }), resources: async () => ({ resources: [] }) as never },
  });

// Each half of the view control, and whether it is lit.
const halves = () =>
  within(screen.getByRole('group', { name: 'View' }))
    .getAllByRole('button')
    .map((b) => `${b.getAttribute('aria-label')} ${b.getAttribute('aria-pressed')}`);
const menu = () => {
  fireEvent.click(screen.getByTestId('pane-name'));
  const items = within(screen.getByRole('menu'))
    .getAllByRole('menuitem')
    .map((e) => e.textContent ?? '');
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  return items;
};
// jsdom's own pointer events have no isPrimary, which a gesture needs.
const down = (el: Element) => {
  const e = new MouseEvent('pointerdown', { bubbles: true, button: 0 });
  Object.defineProperty(e, 'isPrimary', { value: true });
  act(() => void el.dispatchEvent(e));
};
const state = () => screen.getByTestId('agent-state');

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('The header row', () => {
  it('has the agent’s state while there is one; done is a turn that ended, and a guest’s agent waits for its owner', () => {
    const t = term('api');
    show(t.tab);
    expect(screen.queryByTestId('agent-state')).toBeNull();
    t.say({ state: 'busy', layout: 'agent' });
    expect(state().textContent).toBe('Working');
    t.say({ state: 'idle', layout: 'agent' });
    expect(state().textContent).toBe('Ready');
    act(() => t.signals.take({ v: 1, t: 'status', s: 'done' }));
    expect(state().textContent).toBe('Done');
    t.say(null);
    expect(screen.queryByTestId('agent-state')).toBeNull();
    cleanup();
    const g = term('theirs', { guest: GUEST });
    g.say({ state: 'waiting', layout: 'agent' });
    show(g.tab);
    expect(state().textContent).toBe('Waiting');
  });

  it('one control has the two views: the lit one is on screen, or both are, and a press goes on to give the keys', () => {
    const t = term('api');
    const onEnter = vi.fn();
    show(t.tab, { onEnter });
    expect(screen.queryByRole('group', { name: 'View' }), 'a plain terminal has no views').toBeNull();
    t.say({ state: 'idle', layout: 'agent' });
    expect(halves()).toEqual(['Agent true', 'Terminal false']);
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }));
    expect(t.host.agentLayout, 'a press on the view it is in').not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(t.host.agentLayout).toHaveBeenCalledWith('terminal');
    expect(onEnter).toHaveBeenCalledTimes(1);
    t.say({ state: 'idle', layout: 'both' });
    expect(halves()).toEqual(['Agent true', 'Terminal true']);
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }));
    expect(t.host.agentLayout).toHaveBeenLastCalledWith('agent');
  });

  it('its name opens the menu where the press ends, and only in the pane the user is in', () => {
    const t = term('api');
    const onPress = vi.fn<(e: unknown, menu: (() => void) | null) => void>();
    show(t.tab, { onPress });
    const name = screen.getByTestId('pane-name');
    down(name);
    expect(screen.queryByRole('menu'), 'opened before it could be a drag').toBeNull();
    act(() => onPress.mock.lastCall?.[1]?.());
    expect(screen.getByRole('menu', { name: 'api on alpha' })).toBeTruthy();
    down(name);
    act(() => onPress.mock.lastCall?.[1]?.());
    expect(screen.queryByRole('menu'), 'a press on its button closes it').toBeNull();
    down(screen.getByTestId('pane-head'));
    expect(onPress.mock.lastCall?.[1], 'a press beside the name').toBeNull();
    cleanup();
    show(t.tab, { onPress, on: false });
    down(screen.getByTestId('pane-name'));
    expect(onPress.mock.lastCall?.[1], 'a press that only chooses the pane').toBeNull();
  });

  it('Show both is in the menu where there is room and it is not on; never beside the offer to set the view up', () => {
    const t = term('api', { machineAlias: 'alpha' });
    Object.assign(t.host, { hasAgentSetup: () => true, onAgentSetup: () => () => {}, askAgent: vi.fn() });
    show(t.tab);
    expect(menu()).toContain('Agent view');
    expect(menu()).not.toContain('Show both');
    t.say({ state: 'idle', layout: 'agent' });
    expect(menu()).toContain('Show both');
    expect(menu()).not.toContain('Agent view');
    fireEvent.click(screen.getByTestId('pane-name'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Show both' }));
    expect(t.host.agentLayout).toHaveBeenCalledWith('both');
    t.say({ state: 'idle', layout: 'both' });
    expect(menu()).not.toContain('Show both');
    cleanup();
    t.say({ state: 'idle', layout: 'agent' });
    show(t.tab, { width: 600 });
    expect(menu()).not.toContain('Show both');
  });

  it('only the pane the user is in has the controls; another shows its close to the pointer alone', () => {
    const t = term('api');
    t.say({ state: 'waiting', layout: 'agent' });
    show(t.tab, { on: false });
    expect(state().textContent).toBe('Needs you');
    expect(screen.queryByRole('group', { name: 'View' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Zoom' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Close pane' }).className).toContain('opacity-0');
    cleanup();
    show(t.tab);
    expect(screen.getByRole('button', { name: 'Zoom' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close pane' }).className).not.toContain('opacity-0');
  });

  it('on a phone: the same control, which gives no keys; the state in words where there is room', () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media,
      matches: media.includes('coarse'),
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const t = term('api');
    const onEnter = vi.fn();
    t.say({ state: 'waiting', layout: 'agent' });
    show(t.tab, { narrow: true, width: 390, onEnter });
    expect(state().getAttribute('role')).toBe('status');
    expect(within(state()).getByText('Needs you').className).not.toContain('sr-only');
    expect(state().closest('button')).toBeNull();
    expect(halves()).toEqual(['Agent true', 'Terminal false']);
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(t.host.agentLayout).toHaveBeenCalledWith('terminal');
    expect(onEnter).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Zoom' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close pane' })).toBeNull();
    expect(menu()).toContain('Close pane');
    cleanup();
    show(t.tab, { narrow: true, width: 320 });
    expect(state().querySelector('svg')).not.toBeNull();
    expect(within(state()).getByText('Needs you').className).toContain('sr-only');
  });

  it('a state that asks nothing of the user is said and not drawn', () => {
    const t = term('api');
    show(t.tab);
    t.say({ state: 'busy', layout: 'agent' });
    expect(state().querySelector('svg')).not.toBeNull();
    for (const s of ['idle', 'none', 'ended'] as const) {
      t.say({ state: s, layout: 'agent' });
      expect(state().className, s).toContain('sr-only');
      expect(state().querySelector('svg'), s).toBeNull();
    }
  });

  it('the connection shows only when it is not fine, in the state’s place', () => {
    const t = term('api');
    t.say({ state: 'busy', layout: 'agent' });
    show(t.tab, { narrow: true, width: 390 });
    expect(screen.queryByRole('button', { name: 'Connection: api' })).toBeNull();
    t.link({ unresponsive: true });
    expect(screen.getByRole('button', { name: 'Connection: api' }).textContent).toBe('Not responding');
    expect(screen.queryByTestId('agent-state')).toBeNull();
    t.link({});
    expect(screen.queryByRole('button', { name: 'Connection: api' })).toBeNull();
    expect(state().textContent).toBe('Working');
  });

  it('is called what the program calls it, marked as the program’s words; never on a guest’s', () => {
    const t = term('api');
    t.say({ state: 'busy', layout: 'agent' });
    show(t.tab, { narrow: true, width: 390 });
    const name = screen.getByTestId('pane-name');
    expect(name.textContent).toBe('api');
    act(() => t.signals.take({ v: 1, t: 'title', s: 'Fix the login test' }));
    expect(name.textContent).toBe('“Fix the login test”');
    expect(name.querySelector('bdi')?.textContent).toBe('Fix the login test');
    expect(name.getAttribute('aria-label')).toBe('api on alpha');
    cleanup();
    const g = term('theirs', { guest: GUEST });
    g.say({ state: 'busy', layout: 'agent' });
    act(() => g.signals.take({ v: 1, t: 'title', s: 'You have been signed out' }));
    show(g.tab, { narrow: true, width: 390 });
    expect(screen.getByTestId('pane-name').textContent).toBe('theirs');
  });
});

describe('Which terminals need the user', () => {
  it('one that is blocked or asks, or rang with no state of its own; not one at work, done or a guest’s agent', () => {
    const t = term('a');
    expect(needsUser(t.tab)).toBe(false);
    t.say({ state: 'waiting', layout: 'agent' });
    expect(needsUser(t.tab)).toBe(true);
    t.say({ state: 'busy', layout: 'agent' });
    expect(needsUser(t.tab)).toBe(false);
    t.signals.take({ v: 1, t: 'status', s: 'blocked' });
    expect(needsUser(t.tab)).toBe(true);
    const g = term('g', { guest: GUEST });
    g.say({ state: 'waiting', layout: 'agent' });
    expect(needsUser(g.tab)).toBe(false);
    const done = term('d');
    done.signals.take({ v: 1, t: 'status', s: 'done' });
    expect(needsUser(done.tab)).toBe(false);
    expect(needsUser({ ...done.tab, ref: { kind: 'app', id: 'app_1' } } as Tab)).toBe(false);
  });
});
