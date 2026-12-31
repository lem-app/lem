// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBar, InventoryItem, MachineSummary, SessionRow } from '@/api/types';
import { channels, FakeLink, setVisible } from '@/test-channel';
import type { Lock } from '@/lock/keeper';
import { fakeLock } from '@/test-lock';
import { at, known } from '@/test-lock-screens';
import { app } from '@/test-utils';
import { HIDDEN_MS, MOST, RETRY_MS, START_MS } from './machine-channel';
import {
  AGENT_WAIT_MS,
  openSession,
  REFUSED_MS,
  SessionsContext,
  SessionsStore,
  useSessions,
} from './sessions';
import { FakeSessions, aMachine, aSession, aTerminal, listed } from './test-sessions';

function Shown() {
  const s = useSessions();
  return <p>{s === null ? 'off' : `${s.needYou}: ${s.sessions.map((x) => x.title).join(', ')}`}</p>;
}

describe('useSessions', () => {
  it('is null with the Agent view off', () => {
    render(<Shown />);
    expect(screen.getByText('off')).toBeTruthy();
  });

  it('has what waits longest for the user first, then working and idle, the latest first', () => {
    const a = aMachine('a');
    const b = aMachine('b');
    const source = new FakeSessions([
      [
        a,
        listed(
          aSession(a, '1', { title: 'idle', state: 'idle', since: 9 }),
          aSession(a, '2', { title: 'old', since: 1 }),
          aSession(a, '3', { title: 'asks later', state: 'blocked', since: 4 }),
        ),
      ],
      [
        b,
        listed(
          aSession(b, '1', { title: 'new', since: 5 }),
          aSession(b, '2', { title: 'asks', state: 'blocked', since: 2 }),
        ),
      ],
      [aMachine('c'), { state: 'asking' }],
    ]);
    expect(source.getSnapshot().settled).toBe(false);
    render(
      <SessionsContext.Provider value={source}>
        <Shown />
      </SessionsContext.Provider>,
    );
    expect(screen.getByText('2: asks, asks later, new, old, idle')).toBeTruthy();
    act(() => source.set([[a, { state: 'offline' }]]));
    expect(screen.getByText('0:')).toBeTruthy();
    expect(source.getSnapshot().settled).toBe(true);
  });
});

const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('SessionsStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setVisible(true);
  });
  afterEach(() => vi.useRealTimers());

  const A = aMachine('a');
  const B = aMachine('b');
  const row = (name: string, over: Partial<SessionRow> = {}): SessionRow => ({
    terminal: `trm_${name}`,
    title: 'Fix the login',
    folder: '/home/u/shop',
    state: 'working',
    since: 5,
    ...over,
  });
  function setup(machines: [MachineSummary, InventoryItem[]][], lock?: Lock) {
    const x = channels(machines, true, lock);
    const store = new SessionsStore(x.c, x.inventory);
    const is = (m: MachineSummary) =>
      store.getSnapshot().machines.find((e) => e.machine.machine_id === m.machine_id)?.is;
    const link = (m: MachineSummary) => x.live().find((l) => l.machineId === m.machine_id) as FakeLink;
    return { ...x, store, is, link };
  }
  async function asking(machines: [MachineSummary, InventoryItem[]][], lock?: Lock) {
    const x = setup(machines, lock);
    await later(START_MS);
    for (const l of x.made) l.set('open');
    return x;
  }

  it('asks each machine once, however many pages read the list, until it is closed', async () => {
    const x = await asking([[A, [aTerminal('1')]]]);
    x.store.subscribe(() => {});
    x.link(A).say({ s: 'list', sessions: [row('1')], more: false });
    expect(x.made).toHaveLength(1);
    x.store.close();
    expect(x.live()).toHaveLength(0);
    expect(x.store.getSnapshot().sessions).toEqual([]);
    x.setMachines([[A, [aTerminal('1')]]]);
    await later(START_MS);
    expect(x.made).toHaveLength(1);
  });

  it("tells a machine's sessions with the dashboard's own names of it", async () => {
    const t = aTerminal('1', { label: 'shell' });
    const x = await asking([[A, [t, aTerminal('2'), aTerminal('3', { label: 'three' })]]]);
    expect(x.is(A)).toEqual({ state: 'asking' });
    x.link(A).say({
      s: 'list',
      sessions: [
        row('1'),
        row('2', { title: '', folder: '/home/u/shop/' }),
        row('3', { title: '', folder: '', since: Date.now() + 1e9 }),
      ],
      more: true,
    });
    const s = x.store.getSnapshot().sessions;
    expect(s.map((r) => r.title)).toEqual(['three', 'Fix the login', 'shop']);
    expect(s[0]?.since).toBe(Date.now());
    expect(s[1]).toEqual({
      key: 'm_a/trm_1',
      machine: A,
      terminal: t,
      terminals: [t],
      title: 'Fix the login',
      folder: '/home/u/shop',
      state: 'working',
      since: 5,
    });
    expect(x.is(A)).toMatchObject({ state: 'listed', more: true });
  });

  it('the agents of a machine stay as it last said while it is asked again, or runs nothing to ask through', async () => {
    const x = await asking([[A, [aTerminal('1')]]]);
    const agents = () => x.store.getSnapshot().machines[0]?.agents;
    expect(agents()).toBeUndefined();
    x.link(A).say({ s: 'list', sessions: [], more: false, agents: ['claude-code', 'opencode'] });
    expect(agents()).toEqual(['claude-code', 'opencode']);
    x.setMachines([[A, []]]);
    expect(agents()).toEqual(['claude-code', 'opencode']);
    x.setMachines([[A, [aTerminal('1')]]]);
    await later(START_MS);
    x.link(A).set('open');
    x.link(A).say({ s: 'list', sessions: [], more: false });
    expect(agents()).toEqual(['claude-code']);
  });

  it('a machine that gives no list is taken to have Claude Code alone', async () => {
    const x = await asking([[A, [aTerminal('1')]]]);
    x.link(A).say({ s: 'cannot' });
    expect(x.store.getSnapshot().machines[0]?.agents).toEqual(['claude-code']);
  });

  it('lists each session of one terminal, with every terminal of it that is known', async () => {
    const [one, two] = [aTerminal('1'), aTerminal('2')];
    const x = await asking([[A, [one, two]]]);
    const pane = (session: string, terminals: string[]) =>
      row('1', { terminal: terminals[0] ?? '', session, terminals });
    x.link(A).say({
      s: 'list',
      sessions: [pane('k1', ['trm_1', 'trm_2']), pane('k2', ['trm_9', 'trm_2']), pane('k3', ['trm_9'])],
      more: false,
    });
    const s = x.store.getSnapshot().sessions;
    expect(s.map((r) => [r.key, r.session, r.terminal, r.terminals])).toEqual([
      ['m_a/k1', 'k1', one, [one, two]],
      ['m_a/k2', 'k2', two, [two]],
    ]);
  });

  // Planted: a machine that names a terminal of another machine, one there is not, and an app.
  it('shows a row only by a terminal of the machine that was asked', async () => {
    const x = await asking([
      [A, [aTerminal('1'), app('app_1', 'web', 80)]],
      [B, [aTerminal('2')]],
    ]);
    x.link(A).say({
      s: 'list',
      sessions: [row('2'), row('9'), row('x', { terminal: 'app_1' }), row('1')],
      more: false,
    });
    expect(x.store.getSnapshot().sessions.map((s) => s.key)).toEqual(['m_a/trm_1']);
  });

  it('tells offline, an older engine, no list and no sessions apart', async () => {
    const gone = aMachine('gone', { online: false });
    const old = aMachine('old', { engine_version: 'v0.2.9' });
    const bare = aMachine('bare');
    const none = aMachine('none');
    const refuses = aMachine('refuses');
    const x = await asking([
      [gone, [aTerminal('1')]],
      [old, [aTerminal('2')]],
      [bare, [app('app_1', 'web', 80), aTerminal('3', { state: 'exited' })]],
      [none, [aTerminal('4')]],
      [refuses, [aTerminal('5')]],
    ]);
    expect(x.made.map((l) => l.machineId)).toEqual(['m_none', 'm_refuses']);
    x.link(none).say({ s: 'list', sessions: [], more: false });
    x.link(refuses).say({ s: 'cannot' });
    expect(x.is(gone)).toEqual({ state: 'offline' });
    expect(x.is(old)).toEqual({ state: 'old', needs: 'v0.3.2' });
    expect(x.is(bare)).toEqual({ state: 'listed', sessions: [], more: false });
    expect(x.is(none)).toEqual({ state: 'listed', sessions: [], more: false });
    expect(x.is(refuses)).toEqual({ state: 'unavailable', why: 'refused' });
    expect(x.store.getSnapshot().settled).toBe(true);
  });

  it('lists a machine with an older engine while a pane of it is open, and no longer', async () => {
    const old = aMachine('old', { engine_version: 'v0.3.1' });
    const x = await asking([[old, [aTerminal('1')]]]);
    expect(x.is(old)).toEqual({ state: 'old', needs: 'v0.3.2' });
    const pane = new FakeLink(old.machine_id, 'trm_1', 'open');
    x.setPanes([x.pane(pane)]);
    pane.say({ s: 'list', sessions: [row('1')], more: false });
    expect(x.is(old)).toMatchObject({ state: 'listed', sessions: [{ title: 'Fix the login' }] });
    x.setPanes([]);
    expect(x.is(old)).toEqual({ state: 'old', needs: 'v0.3.2' });
    expect(x.made).toEqual([]);
  });

  it('a machine that stops giving its list has none, and the others keep theirs', async () => {
    const x = await asking([
      [A, [aTerminal('1')]],
      [B, [aTerminal('2')]],
    ]);
    x.link(A).say({ s: 'list', sessions: [row('1')], more: false });
    x.link(B).say({ s: 'list', sessions: [row('2')], more: false });
    x.link(A).say({ s: 'cannot' });
    expect(x.is(A)).toEqual({ state: 'unavailable', why: 'refused' });
    expect(x.store.getSnapshot().sessions.map((s) => s.key)).toEqual(['m_b/trm_2']);
    expect(x.live().map((l) => l.machineId)).toEqual(['m_b']);
    const n = x.made.length;
    // The inventory is read again and again meanwhile.
    x.setMachines([
      [A, [aTerminal('1')]],
      [B, [aTerminal('2')]],
    ]);
    await later(REFUSED_MS - 1);
    expect(x.made).toHaveLength(n);
    await later(1);
    expect(x.made).toHaveLength(n + 1);
    // Another engine may give it.
    x.link(A).set('open');
    x.link(A).say({ s: 'cannot' });
    x.setMachines([
      [{ ...A, engine_version: 'v0.3.3' }, [aTerminal('1')]],
      [B, [aTerminal('2')]],
    ]);
    await later(0);
    expect(x.made).toHaveLength(n + 2);
  });

  it('goes back to each machine that gave no list in its own time', async () => {
    const x = await asking([
      [A, [aTerminal('1')]],
      [B, [aTerminal('2')]],
    ]);
    x.link(A).say({ s: 'cannot' });
    await later(REFUSED_MS / 2);
    x.link(B).say({ s: 'cannot' });
    await later(REFUSED_MS / 2);
    expect(x.live().map((l) => l.machineId)).toEqual(['m_a']);
    await later(REFUSED_MS / 2);
    expect(x.live().map((l) => l.machineId)).toEqual(['m_a', 'm_b']);
  });

  const LISTED = { s: 'list' as const, sessions: [row('1')], more: false };
  async function listing() {
    const x = await asking([[A, [aTerminal('1')]]]);
    x.link(A).say(LISTED);
    return { ...x, keys: () => x.store.getSnapshot().sessions.map((s) => s.key) };
  }

  it('keeps what a machine last said while it is asked again, until it says something else', async () => {
    const x = await listing();
    const pane = new FakeLink(A.machine_id, 'trm_1', 'open');
    x.setPanes([x.pane(pane)]);
    pane.say(LISTED);
    x.setPanes([]);
    expect(x.keys(), 'its pane was closed').toEqual(['m_a/trm_1']);
    await later(0);
    x.link(A).set('failed');
    expect(x.keys(), 'it could not be reached').toEqual(['m_a/trm_1']);
    await later(RETRY_MS);
    expect(x.keys(), 'it is tried again').toEqual(['m_a/trm_1']);
    setVisible(false);
    await later(HIDDEN_MS);
    expect(x.live()).toHaveLength(0);
    expect(x.keys(), 'the page was hidden').toEqual(['m_a/trm_1']);
    setVisible(true);
    await later(0);
    x.link(A).set('open');
    expect(x.keys(), 'it is connected to again').toEqual(['m_a/trm_1']);
    x.link(A).say({ ...LISTED, sessions: [] });
    expect(x.is(A)).toEqual({ state: 'listed', sessions: [], more: false });
  });

  it('says that a machine is not being read beside what it last said, until it answers', async () => {
    const x = await listing();
    x.link(A).set('failed');
    expect(x.is(A)).toMatchObject({ state: 'listed', why: 'failed' });
    expect(x.keys()).toEqual(['m_a/trm_1']);
    await later(RETRY_MS);
    expect(x.is(A), 'it is tried again').toMatchObject({ why: 'failed' });
    x.link(A).set('open');
    x.link(A).say(LISTED);
    expect(x.is(A)).not.toHaveProperty('why');

    const last = aMachine('last');
    const others = Array.from({ length: MOST - 1 }, (_, i) => aMachine(`m${i}`));
    const y = await asking([A, ...others, last].map((m) => [m, [aTerminal('1')]]));
    const pane = new FakeLink(last.machine_id, 'trm_1', 'open');
    y.setPanes([y.pane(pane)]);
    pane.say(LISTED);
    expect(y.is(last)).not.toHaveProperty('why');
    y.setPanes([]);
    expect(y.is(last)).toMatchObject({
      state: 'listed',
      sessions: [{ title: 'Fix the login' }],
      why: 'limit',
    });
    y.link(A).say({ s: 'cannot' });
    await later(0);
    y.link(last).set('open');
    y.link(last).say(LISTED);
    expect(y.is(last)).not.toHaveProperty('why');
  });

  // Planted: a machine that is not the one it was, or that this browser may not read, on its own
  // connection and on a pane's.
  it.each([
    ['identity_failed', undefined, 'failed'],
    ['failed', 'identity', 'failed'],
    ['failed', 'unlock', 'locked'],
    ['closed', 'revoked', 'failed'],
  ] as const)('forgets a machine stopped for %s, %s', async (status, by, why) => {
    const more = by === undefined ? {} : by === 'revoked' ? { revoked: true as const } : { lock: by };
    const x = await listing();
    const agents = () => x.store.getSnapshot().machines[0]?.agents;
    expect(agents()).toBeDefined();
    x.link(A).set(status, more);
    expect(x.is(A)).toEqual({ state: 'unavailable', why });
    expect(agents()).toBeUndefined();
    await later(RETRY_MS);
    expect(x.keys()).toEqual([]);

    const y = await listing();
    const pane = new FakeLink(A.machine_id, 'trm_1', 'open');
    y.setPanes([y.pane(pane)]);
    pane.say(LISTED);
    pane.set('connecting');
    expect(y.keys()).toEqual(['m_a/trm_1']);
    pane.set(status, more);
    expect(y.keys(), "a pane's").toEqual([]);
  });

  it('forgets a machine that is offline, has no running terminal or gives no list', async () => {
    for (const end of [
      (x: Awaited<ReturnType<typeof listing>>) => {
        x.link(A).set('failed');
        x.setMachines([[{ ...A, online: false }, [aTerminal('1')]]]);
      },
      (x: Awaited<ReturnType<typeof listing>>) => x.setMachines([[A, [aTerminal('1', { state: 'exited' })]]]),
      (x: Awaited<ReturnType<typeof listing>>) => x.link(A).say({ s: 'cannot' }),
    ]) {
      const x = await listing();
      expect(x.keys()).toEqual(['m_a/trm_1']);
      end(x);
      expect(x.keys()).toEqual([]);
      x.setMachines([[A, [aTerminal('1')]]]);
      await later(0);
      expect(x.keys()).toEqual([]);
    }
  });

  it('never shows an empty list for a machine that is lost', async () => {
    const x = await asking([[A, [aTerminal('1')]]]);
    x.link(A).say({ s: 'list', sessions: [row('1')], more: false });
    // Lost sight of by the control plane, and still connected here.
    x.setMachines([[{ ...A, online: false }, [aTerminal('1')]]]);
    expect(x.is(A)).toMatchObject({ state: 'listed' });
    x.link(A).set('connecting');
    x.link(A).set('open');
    expect(x.is(A), 'the list of before the loss').not.toMatchObject({ state: 'listed' });
    await later(60_000);
    x.link(A).set('connecting');
    x.setMachines([[{ ...A, online: false }, [aTerminal('1')]]]);
    expect(x.is(A)).toEqual({ state: 'offline' });
    x.setMachines([[A, [aTerminal('1')]]]);
    await later(0);
    expect(x.is(A)).toEqual({ state: 'asking' });
    x.link(A).set('failed');
    expect(x.is(A)).toEqual({ state: 'unavailable', why: 'failed' });
    // The next try is under way: until it comes to something, this is what is known.
    await later(RETRY_MS);
    expect(x.live()).toHaveLength(1);
    expect(x.is(A)).toEqual({ state: 'unavailable', why: 'failed' });
  });

  it('says that a machine is locked, until the passkey was used', async () => {
    const x = await asking([[A, [aTerminal('1')]]]);
    x.link(A).set('failed', { lock: 'unlock' });
    expect(x.is(A)).toEqual({ state: 'unavailable', why: 'locked' });
    await later(RETRY_MS);
    expect(x.is(A)).toEqual({ state: 'unavailable', why: 'locked' });
    x.made[0]?.stopped?.righted();
    await later(0);
    expect(x.is(A)).toEqual({ state: 'asking' });
    x.link(A).set('failed', { lock: 'identity' });
    expect(x.is(A), 'a passkey does not put this right').toEqual({ state: 'unavailable', why: 'failed' });
    await later(RETRY_MS);
    expect(x.is(A)).toEqual({ state: 'unavailable', why: 'failed' });
  });

  it('forgets what a machine said as soon as this browser has to unlock again, in a page asleep too', async () => {
    const machines = known({ [A.machine_id]: at('locked') });
    const lock = fakeLock({ state: 'open', ...machines });
    const x = await asking([[A, [aTerminal('1')]]], lock);
    x.link(A).say({ s: 'list', sessions: [row('1')], more: false });
    setVisible(false);
    await later(HIDDEN_MS);
    expect(x.store.getSnapshot().sessions).toHaveLength(1);
    lock.show({ state: 'locked' });
    expect(x.store.getSnapshot()).toMatchObject({ sessions: [], needYou: 0 });
    expect(x.is(A)).toEqual({ state: 'unavailable', why: 'locked' });
  });

  // Planted: a host that is not who it says it is, on a machine that goes away and comes back. The
  // list asks for such a machine anew each time.
  it('never goes back by itself to a machine whose identity check failed', async () => {
    const x = await asking([[A, [aTerminal('1')]]]);
    x.link(A).set('identity_failed');
    for (let i = 0; i < 5; i++) {
      x.setMachines([[{ ...A, online: false }, [aTerminal('1')]]]);
      await later(0);
      x.setMachines([[A, [aTerminal('1')]]]);
      await later(RETRY_MS);
    }
    expect(x.made).toHaveLength(1);
    expect(x.is(A)).toEqual({ state: 'unavailable', why: 'failed' });
  });
});

describe('openSession', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const m = aMachine('a');
  const s = aSession(m, '1');
  function pane(bar: AgentBar | null, over: { guest?: unknown; machineId?: string } = {}) {
    const fns = new Set<() => void>();
    const host = {
      agent: () => bar,
      onAgent: (fn: () => void) => {
        fns.add(fn);
        return () => fns.delete(fn);
      },
      agentLayout: vi.fn(),
    };
    const tab = { machineId: m.machine_id, ref: s.terminal.ref, host, ...over };
    const ws = { open: vi.fn(async () => 'tab'), snapshot: { tabs: [tab] } } as unknown as Parameters<
      typeof openSession
    >[0];
    const say = (b: AgentBar | null) => {
      bar = b;
      for (const fn of [...fns]) fn();
    };
    return { ws, host, say, watched: () => fns.size };
  }

  it("opens the row's own terminal and turns its pane to the agent once it says it has one", async () => {
    const p = pane(null);
    await openSession(p.ws, s);
    expect(p.ws.open).toHaveBeenCalledWith(m.machine_id, m.alias, s.terminal);
    p.say(null);
    expect(p.host.agentLayout).not.toHaveBeenCalled();
    p.say({ state: 'busy', layout: 'terminal' });
    expect(p.host.agentLayout.mock.calls).toEqual([['agent']]);
    // From here the layout is the user's.
    p.say({ state: 'busy', layout: 'terminal' });
    expect(p.host.agentLayout).toHaveBeenCalledTimes(1);
    expect(p.watched()).toBe(0);
  });

  it('hands a session with a key to the pane that shows it, else to one that is open, else to the first', async () => {
    const terminals = ['1', '2', '3'].map((n) => aTerminal(n));
    const of = aSession(m, '1', { session: 'k1', terminals });
    const opened = async (panes: Record<string, string | null>) => {
      const hosts = Object.entries(panes).map(([n, session]) => ({
        n,
        agent: () => ({ state: 'idle', layout: 'both', ...(session === null ? {} : { session }) }),
        openSession: vi.fn(),
        agentLayout: vi.fn(),
      }));
      const tabs = hosts.map((host) => ({ machineId: m.machine_id, ref: aTerminal(host.n).ref, host }));
      const ws = { open: vi.fn(async () => 'tab'), snapshot: { tabs } };
      await openSession(ws as unknown as Parameters<typeof openSession>[0], of);
      expect(hosts.every((h) => h.agentLayout.mock.calls.length === 0)).toBe(true);
      const told = hosts.filter((h) => h.openSession.mock.calls.length > 0).map((h) => h.n);
      return [ws.open.mock.calls.map((c) => (c as unknown[])[2]), told];
    };
    expect(await opened({ 2: 'k2', 3: 'k1' })).toEqual([[terminals[2]], ['3']]);
    expect(await opened({ 2: 'k2' })).toEqual([[terminals[1]], ['2']]);
    expect(await opened({})).toEqual([[terminals[0]], []]);
  });

  it('leaves a pane that shows the agent as it is, and one that never says so', async () => {
    const shows = pane({ state: 'idle', layout: 'agent' });
    await openSession(shows.ws, s);
    expect(shows.host.agentLayout).not.toHaveBeenCalled();
    const never = pane(null);
    await openSession(never.ws, s);
    await later(AGENT_WAIT_MS);
    never.say({ state: 'busy', layout: 'terminal' });
    expect(never.host.agentLayout).not.toHaveBeenCalled();
    const guest = pane({ state: 'idle', layout: 'terminal' }, { guest: { shareId: 'x' } });
    await openSession(guest.ws, s);
    expect(guest.host.agentLayout).not.toHaveBeenCalled();
  });
});
