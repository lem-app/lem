// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The pane's one header row: what it shows of a coding agent, in the dashboard's own words, and on
// a phone the way to the other terminals.

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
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

const show = (tab: Tab, more: { narrow?: boolean; width?: number; onEnter?: () => void } = {}) =>
  renderSignedIn(<TestPaneHeader tab={tab} {...more} />, {
    api: { machines: async () => ({ machines: [] }), resources: async () => ({ resources: [] }) as never },
  });

const buttons = () =>
  within(screen.getByRole('group', { name: 'Layout' }))
    .getAllByRole('button')
    .map((b) => b.textContent);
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

  it('on a desktop: every layout there is room for, and a press goes on to give the keys', () => {
    const t = term('api');
    const onEnter = vi.fn();
    t.say({ state: 'idle', layout: 'agent' });
    show(t.tab, { onEnter });
    expect(buttons()).toEqual(['Agent', 'Terminal', 'Both']);
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(t.host.agentLayout).toHaveBeenCalledWith('terminal');
    expect(onEnter).toHaveBeenCalledTimes(1);
    cleanup();
    show(t.tab, { width: 600 });
    expect(buttons()).toEqual(['Agent', 'Terminal']);
    cleanup();
    show(t.tab, { width: 380 });
    expect(buttons()).toEqual(['Terminal']);
  });

  it('on a phone: the state is its icon, with its word for a screen reader; one button, and no keys', () => {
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
    expect(state().querySelector('svg')).not.toBeNull();
    expect(within(state()).getByText('Needs you').className).toContain('sr-only');
    expect(state().closest('button')).toBeNull();
    expect(buttons()).toEqual(['Terminal']);
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(t.host.agentLayout).toHaveBeenCalledWith('terminal');
    expect(onEnter).not.toHaveBeenCalled();
    t.say({ state: 'waiting', layout: 'terminal' });
    expect(buttons()).toEqual(['Agent']);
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
