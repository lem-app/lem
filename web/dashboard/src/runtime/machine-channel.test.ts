// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import { channels, FakeLink, setVisible } from '@/test-channel';
import {
  ENDED_MS,
  HIDDEN_MS,
  MOST,
  RETRY_MAX_MS,
  RETRY_MS,
  START_MS,
  type Asker,
  type ChannelState,
} from './machine-channel';
import { aMachine, aTerminal } from './test-sessions';

const A = aMachine('a');
const B = aMachine('b');
const LIST = { s: 'list' as const, sessions: [], more: false };

beforeEach(() => {
  vi.useFakeTimers();
  setVisible(true);
});
afterEach(() => vi.useRealTimers());

const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);
function asker() {
  const states: ChannelState[] = [];
  const said: string[] = [];
  const a: Asker<'sessions'> = { is: (s) => states.push(s), said: (m) => said.push(m.s) };
  return { ...a, states, said, a };
}

describe('MachineChannels', () => {
  it('makes no connection while nobody asks', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    await later(START_MS * 10);
    expect(x.made).toEqual([]);
  });

  it('makes one connection to a machine however many ask, and closes it when none does', async () => {
    const x = channels([[A, [aTerminal('1'), aTerminal('2')]]]);
    const one = asker();
    const two = asker();
    const three = asker();
    const stops = [x.c.ask(A.machine_id, 'sessions', one.a), x.c.ask(A.machine_id, 'sessions', two.a)];
    await later(START_MS);
    expect(x.made).toHaveLength(1);
    const [link] = x.made as [FakeLink];
    expect(link.start).toHaveBeenCalledTimes(1);
    link.set('open');
    link.say(LIST);
    stops.push(x.c.ask(A.machine_id, 'sessions', three.a));
    await later(RETRY_MAX_MS);
    expect(x.made).toHaveLength(1);
    // Whoever asks later is told at once what was said last.
    for (const a of [one, two, three]) expect([a.states.at(-1), a.said]).toEqual(['open', ['list']]);
    stops[0]?.();
    stops[1]?.();
    expect(link.close).not.toHaveBeenCalled();
    stops[2]?.();
    stops[2]?.();
    expect(link.close).toHaveBeenCalledTimes(1);
    expect(link.asked.size).toBe(0);
  });

  it('makes one while the first is still being made', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    await later(START_MS);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    x.setMachines([[A, [aTerminal('1')]]]);
    await later(0);
    expect(x.made).toHaveLength(1);
  });

  it('lets the panes of a loading page go first', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    await later(START_MS - 1);
    expect(x.made).toEqual([]);
    const pane = new FakeLink(A.machine_id, 'trm_1', 'connecting');
    x.setPanes([x.pane(pane)]);
    await later(60_000);
    expect(x.made).toEqual([]);
    pane.set('failed');
    await later(0);
    expect(x.made).toHaveLength(1);
  });

  it('uses an open pane of that machine and closes its own connection for it', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    const [own] = x.made as [FakeLink];
    own.set('open');
    const pane = new FakeLink(A.machine_id, 'trm_1', 'connecting');
    x.setPanes([x.pane(pane)]);
    expect(own.close).not.toHaveBeenCalled();
    pane.set('open');
    expect(own.close).toHaveBeenCalledTimes(1);
    expect([...pane.asked.keys()]).toEqual(['sessions']);
    pane.say(LIST);
    expect(a.said).toEqual(['list']);
    x.setPanes([]);
    await later(0);
    expect(x.live()).toHaveLength(1);
    expect(pane.close).not.toHaveBeenCalled();
    expect(pane.asked.size).toBe(0);
  });

  // Planted: panes that may be told nothing of a whole machine, on that very machine.
  it("asks nothing of a guest's pane, an app's or another machine's", async () => {
    const x = channels([[A, []]]);
    const guest = new FakeLink(A.machine_id, 'trm_1', 'open');
    const app = new FakeLink(A.machine_id, 'app_1', 'open');
    const other = new FakeLink(B.machine_id, 'trm_1', 'open');
    x.setPanes([x.pane(guest, { guest: { shareId: 's' } }), x.pane(app, { kind: 'app' }), x.pane(other)]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    for (const l of [guest, app, other]) expect(l.asked.size).toBe(0);
    expect(a.states).toEqual(['waiting']);
  });

  it('says what a lost connection said no longer, and that machine alone', async () => {
    const x = channels([
      [A, [aTerminal('1')]],
      [B, [aTerminal('2')]],
    ]);
    const a = asker();
    const b = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    x.c.ask(B.machine_id, 'sessions', b.a);
    await later(START_MS);
    for (const l of x.made) {
      l.set('open');
      l.say(LIST);
    }
    const [one] = x.made as [FakeLink];
    one.set('connecting');
    const late = asker();
    x.c.ask(A.machine_id, 'sessions', late.a);
    expect(late).toMatchObject({ states: ['waiting'], said: [] });
    one.set('failed');
    expect(a.states).toEqual(['waiting', 'open', 'waiting', 'failed']);
    expect(b.states).toEqual(['waiting', 'open']);
  });

  it('tries a machine that fails again, later and later, and one that comes back at once', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    await later(START_MS);
    for (let wait = RETRY_MS; wait < RETRY_MAX_MS * 2; wait *= 2) {
      const n = x.made.length;
      x.made.at(-1)?.set('failed');
      const ms = Math.min(wait, RETRY_MAX_MS);
      await later(ms - 1);
      expect(x.made).toHaveLength(n);
      await later(1);
      expect(x.made).toHaveLength(n + 1);
    }
    x.made.at(-1)?.set('failed');
    const n = x.made.length;
    x.setMachines([[{ ...A, online: false }, [aTerminal('1')]]]);
    await later(RETRY_MAX_MS * 2);
    expect(x.made).toHaveLength(n);
    x.setMachines([[A, [aTerminal('1')]]]);
    await later(0);
    expect(x.made).toHaveLength(n + 1);
  });

  // Planted: a host that is not who it says it is.
  it('does not go back to a machine whose identity check failed', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    x.made[0]?.set('identity_failed');
    x.setMachines([[{ ...A, online: false }, [aTerminal('1')]]]);
    x.setMachines([[A, [aTerminal('1')]]]);
    await later(RETRY_MAX_MS * 4);
    expect(x.made).toHaveLength(1);
    expect(a.states.at(-1)).toBe('failed');
  });

  // Planted: a connection that got the relay after all, at its start or when its path changed.
  it('lets go of its own connection once it goes by the relay, having asked nothing over it', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    const [one] = x.made as [FakeLink];
    one.set('open', { path: 'relay' });
    expect(one.close).toHaveBeenCalledTimes(1);
    expect(one.heard, 'it was asked before it was seen which way it goes').toBe(false);
    expect(a).toMatchObject({ states: ['waiting', 'pane'], said: [] });
    await later(RETRY_MS);
    const two = x.made[1] as FakeLink;
    two.set('open');
    two.say(LIST);
    expect(a).toMatchObject({ states: ['waiting', 'pane', 'open'], said: ['list'] });
    two.set('open', { path: 'relay' });
    expect(two.close).toHaveBeenCalledTimes(1);
    expect(a.states.at(-1)).toBe('pane');
  });

  it("asks over a pane's connection whichever way that goes", async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    x.made[0]?.set('failed', { noPath: true });
    expect(a.states.at(-1)).toBe('pane');
    const pane = new FakeLink(A.machine_id, 'trm_1', 'connecting');
    x.setPanes([x.pane(pane)]);
    expect(a.states.at(-1)).toBe('waiting');
    pane.set('open', { path: 'relay' });
    pane.say(LIST);
    expect(a).toMatchObject({ states: ['waiting', 'pane', 'waiting', 'open'], said: ['list'] });
    expect(pane.close).not.toHaveBeenCalled();
    await later(RETRY_MAX_MS);
    expect(x.made).toHaveLength(1);
  });

  it('says what the last try came to until another comes to something else', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    x.made[0]?.set('connecting');
    x.made[0]?.set('failed', { noPath: true });
    await later(RETRY_MS);
    x.made[1]?.set('connecting');
    x.made[1]?.set('failed', { noPath: true });
    await later(RETRY_MS * 2);
    expect(x.made).toHaveLength(3);
    expect(a.states).toEqual(['waiting', 'pane']);
    x.made[2]?.set('failed');
    expect(a.states.at(-1)).toBe('failed');
    // Gone and back: what was found out is no longer of it.
    x.setMachines([[{ ...A, online: false }, [aTerminal('1')]]]);
    x.setMachines([[A, [aTerminal('1')]]]);
    expect(a.states).toEqual(['waiting', 'pane', 'failed', 'waiting']);
  });

  it('goes on through another terminal when the one it was made through has ended', async () => {
    const x = channels([[A, [aTerminal('1'), aTerminal('2')]]]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    x.made[0]?.set('open');
    x.made[0]?.say({ s: 'ended' });
    await later(0);
    expect(a.said).toEqual([]);
    expect(x.made.map((l) => l.terminal)).toEqual(['trm_1', 'trm_2']);
    expect(x.live()).toHaveLength(1);
    x.made[1]?.set('open');
    x.made[1]?.say({ s: 'ended' });
    await later(ENDED_MS - 1);
    expect(x.made).toHaveLength(2);
  });

  it("goes on through a connection of its own when a pane's terminal has ended", async () => {
    const x = channels([[A, [aTerminal('1'), aTerminal('2')]]]);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    const pane = new FakeLink(A.machine_id, 'trm_1', 'open');
    x.setPanes([x.pane(pane)]);
    await later(START_MS);
    expect(x.made).toEqual([]);
    pane.say({ s: 'ended' });
    await later(0);
    expect(x.made).toHaveLength(1);
    expect(pane.asked.size).toBe(0);
  });

  it('keeps as many connections as it may, and says so of the others', async () => {
    const all: MachineSummary[] = Array.from({ length: MOST + 2 }, (_, i) => aMachine(`m${i}`));
    const x = channels(all.map((m) => [m, [aTerminal('1')]]));
    const askers = all.map((m) => {
      const a = asker();
      return { ...a, stop: x.c.ask(m.machine_id, 'sessions', a.a) };
    });
    await later(START_MS);
    expect(x.live()).toHaveLength(MOST);
    expect(askers.map((a) => a.states.at(-1))).toEqual([
      ...Array<string>(MOST).fill('waiting'),
      'limit',
      'limit',
    ]);
    askers[0]?.stop();
    await later(0);
    expect(x.live()).toHaveLength(MOST);
    expect(askers.at(-2)?.states.at(-1)).toBe('waiting');
  });

  it('closes them all once the page was hidden for its time, and makes them again when it is back', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    await later(START_MS);
    x.made[0]?.set('open');
    setVisible(false);
    await later(HIDDEN_MS - 1);
    expect(x.live()).toHaveLength(1);
    await later(1);
    expect(x.live()).toHaveLength(0);
    await later(RETRY_MAX_MS);
    expect(x.made).toHaveLength(1);
    setVisible(true);
    await later(0);
    expect(x.live()).toHaveLength(1);
  });

  it("makes them again after a phone's sleep, in which no timer ran", async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    await later(START_MS);
    x.made[0]?.set('open');
    setVisible(false);
    vi.setSystemTime(Date.now() + HIDDEN_MS);
    setVisible(true);
    await later(0);
    expect(x.made).toHaveLength(2);
    expect(x.live()).toHaveLength(1);
    // A look elsewhere is no sleep.
    setVisible(false);
    await later(1000);
    setVisible(true);
    await later(0);
    expect(x.made).toHaveLength(2);
  });

  it('makes none in a page opened in the background until it is shown', async () => {
    setVisible(false);
    const x = channels([[A, [aTerminal('1')]]]);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    await later(HIDDEN_MS * 2);
    expect(x.made).toEqual([]);
    setVisible(true);
    await later(0);
    expect(x.made).toHaveLength(1);
  });

  it('ends with the sign-in, one still being made included', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    vi.advanceTimersByTime(START_MS);
    x.signOut();
    await later(0);
    expect(x.made.map((l) => [l.start.mock.calls.length, l.close.mock.calls.length])).toEqual([[0, 1]]);
    x.setMachines([[A, [aTerminal('1')]]]);
    await later(RETRY_MAX_MS);
    expect(x.made).toHaveLength(1);
    const y = channels([[A, [aTerminal('1')]]]);
    y.c.ask(A.machine_id, 'sessions', asker().a);
    await later(START_MS);
    y.signOut();
    expect(y.made[0]?.close).toHaveBeenCalledWith('signout');
  });
});
