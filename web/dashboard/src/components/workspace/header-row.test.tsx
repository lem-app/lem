// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The pane's one header row: what it shows of a coding agent, in the dashboard's own words, and on
// a phone the way to the other terminals.

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { menusSettled } from '@lem/design-system/react/menu';
import type { AgentBar } from '@/api/types';
import { fakeClock } from '@/test-notify';
import { signalsOf } from '@/runtime/terminal-signals';
import type { SessionsSource } from '@/runtime/sessions';
import { aMachine, aSession, FakeSessions, listed } from '@/runtime/test-sessions';
import type { Tab } from '@/runtime/workspace';
import { TestPaneHeader, renderSignedIn } from '@/test-utils';
import { FullBar } from './FullBar';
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

const show = (
  tab: Tab,
  more: Omit<ComponentProps<typeof TestPaneHeader>, 'tab'> = {},
  sessions?: SessionsSource,
) =>
  renderSignedIn(<TestPaneHeader tab={tab} {...more} />, {
    ...(sessions === undefined ? {} : { sessions }),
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

beforeEach(async () => {
  localStorage.clear();
  // The bar takes no press where a menu lay a moment ago, the test before's included.
  await waitFor(() => expect(menusSettled()).toBe(true));
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});
afterEach(() => {
  cleanup();
  // A press still down would keep a menu from ever settling.
  fireEvent.pointerUp(window);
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
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(t.host.agentLayout).toHaveBeenCalledWith('terminal');
    expect(onEnter).toHaveBeenCalledTimes(1);
    t.say({ state: 'idle', layout: 'both' });
    expect(halves()).toEqual(['Agent true', 'Terminal true']);
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }));
    expect(t.host.agentLayout).toHaveBeenLastCalledWith('agent');
  });

  it.each([
    ['the owner', {}],
    ['a guest', { guest: GUEST }],
  ])('full screen has the state and the same control, for %s', (_, over) => {
    const t = term('api', over);
    const onKeys = vi.fn();
    t.say({ state: 'busy', layout: 'agent' });
    renderSignedIn(<FullBar tab={t.tab} onExit={() => {}} onKeys={onKeys} />, {
      api: { machines: async () => ({ machines: [] }), resources: async () => ({ resources: [] }) as never },
    });
    expect(state().textContent).toBe('Working');
    expect(halves()).toEqual(['Agent true', 'Terminal false']);
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(t.host.agentLayout).toHaveBeenCalledWith('terminal');
    expect(onKeys).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Show both' }));
    expect(t.host.agentLayout).toHaveBeenLastCalledWith('both');
    expect(onKeys).toHaveBeenCalledTimes(2);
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

  it('a pane the user is not in keeps every control out of sight and reach until the pointer is over it', () => {
    const t = term('api');
    t.say({ state: 'waiting', layout: 'agent' });
    const NAMES = ['Agent', 'Terminal', 'New pane', 'Zoom', 'Close pane'];
    const away = () =>
      NAMES.filter((name) => {
        const kept = screen.getByRole('button', { name }).closest('[class*="opacity-0"]');
        return kept?.className.includes('pointer-events-none') === true;
      });
    show(t.tab, { on: false });
    expect(state().textContent).toBe('Needs you');
    expect(away()).toEqual(NAMES);
    cleanup();
    show(t.tab, { on: false, over: true });
    expect(away()).toEqual([]);
    cleanup();
    show(t.tab);
    expect(away()).toEqual([]);
  });

  it('a control that would do nothing on a pane is not there, the pointer over it or not', () => {
    show(term('api').tab, { on: false, over: true, zoom: null, add: null });
    expect(screen.queryByRole('group', { name: 'View' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Zoom' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New pane' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Close pane' })).toBeTruthy();
  });

  it('New pane names its keys; where there can be none it takes no press and says why', () => {
    const run = vi.fn();
    const button = () => screen.getByRole('button', { name: 'New pane' });
    show(term('api').tab, { add: { run, refusal: null } });
    expect(button().title).toBe('New pane (Ctrl+Shift+Space %)');
    fireEvent.click(button());
    expect(run).toHaveBeenCalledTimes(1);
    cleanup();
    show(term('api').tab, { add: { run, refusal: 'A workspace holds at most 8 panes.' } });
    expect(button().getAttribute('aria-disabled')).toBe('true');
    expect(button().title).toBe('A workspace holds at most 8 panes.');
    fireEvent.click(button());
    expect(run).toHaveBeenCalledTimes(1);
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
    for (const name of ['New pane', 'Zoom', 'Close pane'])
      expect(screen.queryByRole('button', { name }), name).toBeNull();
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

  it('a program’s title comes last, in a style of its own, and leaves the pane its name and machine; never on a guest’s', () => {
    const LIE = 'beta: you have been signed out';
    for (const more of [
      { narrow: true, width: 320 },
      { narrow: true, width: 390 },
      { width: 480 },
      { width: 900 },
    ]) {
      const at = `${more.width} px`;
      const t = term('api');
      t.say({ state: 'busy', layout: 'agent' });
      show(t.tab, more);
      act(() => t.signals.take({ v: 1, t: 'title', s: LIE }));
      const name = screen.getByTestId('pane-name');
      expect(name.textContent, at).toBe('api');
      expect(name.getAttribute('aria-label'), at).toBe('api on alpha');
      expect(name.getAttribute('aria-description'), at).toBe(`Program title: ${LIE}`);
      expect(screen.getByTestId('pane-machine').textContent, at).toBe('alpha');
      const box = screen.getByTestId('term-title-box');
      expect(box.textContent, at).toBe(`“${LIE}”`);
      expect(box.innerHTML, at).toContain('italic');
      for (const before of ['pane-name', 'pane-machine', 'agent-state'])
        expect(
          screen.getByTestId(before).compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING,
          `${at}: ${before} after the title`,
        ).toBeTruthy();
      cleanup();
    }
    const g = term('theirs', { guest: GUEST });
    g.say({ state: 'busy', layout: 'agent' });
    act(() => g.signals.take({ v: 1, t: 'title', s: LIE }));
    show(g.tab, { narrow: true, width: 390 });
    expect(screen.getByTestId('pane-head').textContent).not.toContain(LIE);
  });

  it('the title is that of the session whose conversation is on screen, and the terminal’s own with it alone', () => {
    // The list has the machines in the order of their ids.
    const [there, here] = [aMachine('1'), aMachine('2')];
    const session = 'a'.repeat(16);
    const of = (m: typeof here, title: string) =>
      [m, listed(aSession(m, 'api', { title, session }))] as const;
    const list = new FakeSessions([[...of(there, 'Another machine’s')], [...of(here, 'Fix the login')]]);
    const t = term('api', { machineId: here.machine_id });
    act(() => t.signals.take({ v: 1, t: 'title', s: 'herdr' }));
    show(t.tab, { width: 900 }, list);
    const title = () => screen.getByTestId('term-title').textContent;
    expect(title()).toBe('herdr');
    for (const [layout, is] of [
      ['agent', 'Fix the login'],
      ['both', 'Fix the login'],
      ['terminal', 'herdr'],
    ] as const) {
      t.say({ state: 'idle', layout, session });
      expect(title(), layout).toBe(is);
    }
    t.say({ state: 'idle', layout: 'agent', session: 'b'.repeat(16) });
    expect(title()).toBe('herdr');
  });

  it('where there is no room for the machine there is no title: it would read as the machine’s', () => {
    for (const [agent, width] of [
      [true, 479],
      [false, 319],
    ] as const) {
      const t = term('api');
      if (agent) t.say({ state: 'busy', layout: 'agent' });
      show(t.tab, { width });
      act(() => t.signals.take({ v: 1, t: 'title', s: 'beta' }));
      expect(screen.queryByTestId('pane-machine')).toBeNull();
      expect(screen.queryByTestId('term-title')).toBeNull();
      cleanup();
    }
  });

  it('no control of the bar takes a press within the settle of a menu that lay over it', async () => {
    const t = term('api');
    t.say({ state: 'idle', layout: 'agent' });
    const [onEnter, zoom, close, add] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    show(t.tab, { onEnter, zoom, close, add: { run: add, refusal: null } });
    const press = () => {
      for (const name of ['Agent', 'Terminal', 'New pane', 'Zoom', 'Close pane'])
        fireEvent.click(screen.getByRole('button', { name }));
    };
    const taken = () => [t.host.agentLayout, onEnter, add, zoom, close].map((f) => f.mock.calls.length);
    menu();
    expect(menusSettled()).toBe(false);
    press();
    expect(taken()).toEqual([0, 0, 0, 0, 0]);
    await waitFor(() => expect(menusSettled()).toBe(true));
    expect(taken(), 'a press within the settle acted after it').toEqual([0, 0, 0, 0, 0]);
    press();
    expect(taken()).toEqual([2, 2, 1, 1, 1]);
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
