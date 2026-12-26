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
import { LIST_PER_TERMINAL, LIST_TERMINAL_MS } from './list-permits';
import { resourceKey } from './reconnect';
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

  it('lets the pane of a terminal just made go first, on a page long open', async () => {
    const x = channels([
      [A, []],
      [B, [aTerminal('9')]],
    ]);
    const asks = asker();
    x.c.ask(B.machine_id, 'sessions', asker().a);
    await later(60_000);
    expect(x.made.map((l) => l.machineId)).toEqual([B.machine_id]);
    // The list is asked for once a terminal runs there, which is before its pane is.
    x.setMachines([
      [A, [aTerminal('1')]],
      [B, [aTerminal('9')]],
    ]);
    x.c.ask(A.machine_id, 'sessions', asks.a);
    await later(START_MS - 1);
    const pane = new FakeLink(A.machine_id, 'trm_1');
    x.setPanes([x.pane(pane)]);
    await later(60_000);
    pane.set('open');
    expect([x.made.length, asks.states.at(-1)]).toEqual([1, 'open']);
    // One that no pane is opened for has its machine asked all the same.
    pane.set('closed');
    x.setPanes([]);
    await later(0);
    expect(x.made).toHaveLength(2);
  });

  it('asks through the terminal least used, and waits by itself once none may be asked through', async () => {
    const x = channels([[A, [aTerminal('1'), aTerminal('2')]]], false);
    const key = (t: string) => resourceKey(A.machine_id, `trm_${t}`);
    for (let i = 0; i < LIST_PER_TERMINAL; i++) await x.permits.take(key('1'));
    const asks = asker();
    x.c.ask(A.machine_id, 'sessions', asks.a);
    await later(0);
    expect(x.made.map((l) => l.terminal)).toEqual(['trm_2']);
    // Another page was first: this is no failure of the machine's.
    for (let i = 0; i < LIST_PER_TERMINAL; i++) await x.permits.take(key('2'));
    x.made[0]?.set('failed', { spent: true });
    await later(LIST_TERMINAL_MS - 1);
    expect([x.made.length, asks.states]).toEqual([1, ['waiting']]);
    await later(1);
    expect(x.made).toHaveLength(2);
  });

  it('waits for no pane where the page opens none', async () => {
    const x = channels([[A, [aTerminal('1')]]], false);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    await later(0);
    expect(x.made).toHaveLength(1);
  });

  // Planted: a timer that fires a millisecond early, and a clock that reaches the time while the
  // page is still at it, after any number of looks at the clock.
  it.each([
    ['its first', START_MS, false],
    ['its next', RETRY_MS, true],
  ])('makes %s connection though the clock ticks as it looks', async (_, wait, again) => {
    for (let looks = 0; looks < 8; looks++) {
      const x = channels([[A, [aTerminal('1')]]]);
      x.c.ask(A.machine_id, 'sessions', asker().a);
      if (again) {
        await later(START_MS);
        x.made[0]?.set('failed');
      }
      const before = x.made.length;
      await later(wait - 1);
      const early = Date.now();
      let left = looks;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => (left-- > 0 ? early : early + 1));
      x.setMachines([[A, [aTerminal('1')]]]);
      clock.mockRestore();
      await later(1000);
      expect(x.made, `after ${looks} looks`).toHaveLength(before + 1);
      x.c.close();
    }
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
  it.each(['identity_failed', 'stale'] as const)('does not go back to a machine after %s', async (status) => {
    const x = channels([[A, [aTerminal('1')]]]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    x.made[0]?.set(status);
    x.setMachines([[{ ...A, online: false }, [aTerminal('1')]]]);
    x.setMachines([[A, [aTerminal('1')]]]);
    await later(RETRY_MAX_MS * 4);
    expect(x.made).toHaveLength(1);
    expect(a.states).not.toContain('failed');
    expect(a.states.at(-1)).toBe('stopped');
  });

  it.each([
    ['identity_failed', undefined, 'stopped'],
    ['failed', 'identity', 'stopped'],
    ['failed', 'unlock', 'locked'],
  ] as const)('says once that a pane was stopped (%s, %s), and asks anew', async (status, lock, state) => {
    const x = channels([[A, [aTerminal('1'), aTerminal('2')]]]);
    const good = new FakeLink(A.machine_id, 'trm_1', 'open');
    const bad = new FakeLink(A.machine_id, 'trm_2', 'connecting');
    x.setPanes([x.pane(good), x.pane(bad)]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    good.say(LIST);
    bad.set(status, lock === undefined ? {} : { lock });
    expect(a.states).toEqual(['waiting', 'open', state, 'open']);
    good.say(LIST);
    bad.set(status, lock === undefined ? {} : { lock });
    expect(a).toMatchObject({ states: ['waiting', 'open', state, 'open'], said: ['list', 'list'] });
  });

  it('keeps a working connection when a pane finds the page too old', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    const [own] = x.made as [FakeLink];
    own.set('open');
    own.say(LIST);
    const pane = new FakeLink(A.machine_id, 'trm_1', 'connecting');
    x.setPanes([x.pane(pane)]);
    pane.set('stale');
    expect(a).toMatchObject({ states: ['waiting', 'open'], said: ['list'] });
    expect(x.live()).toEqual([own]);
  });

  it('tries a machine later whose access was revoked', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    x.made[0]?.set('closed', { revoked: true });
    expect(a.states).toEqual(['waiting', 'stopped', 'failed']);
    await later(RETRY_MS);
    expect(x.live()).toHaveLength(1);
  });

  // Planted: another key named for a machine this browser knows, and a browser not unlocked.
  it.each([
    ['identity', 'stopped'],
    ['unlock', 'locked'],
  ] as const)(
    'stopped by Lock for %s, goes back to a machine once that is put right and no sooner',
    async (lock, state) => {
      const all = Array.from({ length: MOST + 1 }, (_, i) => aMachine(`m${i}`));
      const id = all[0]?.machine_id ?? '';
      const list = (online: boolean) =>
        x.setMachines(all.map((m) => [{ ...m, online: online || m.machine_id !== id }, [aTerminal('1')]]));
      const x = channels([]);
      list(true);
      const stop = x.c.ask(id, 'sessions', asker().a);
      for (const m of all.slice(1)) x.c.ask(m.machine_id, 'sessions', asker().a);
      await later(START_MS);
      const [own] = x.made as [FakeLink];
      own.set('failed', { lock });
      expect(own.close).toHaveBeenCalledTimes(1);
      expect(own.stopped?.was).toBe(lock);
      // The place it held is another machine's.
      list(true);
      await later(0);
      expect(x.live().map((l) => l.machineId)).toEqual(all.slice(1).map((m) => m.machine_id));
      // Neither time nor the machine's going away and coming back is what it waits for.
      stop();
      list(false);
      const again = asker();
      x.c.ask(id, 'sessions', again.a);
      list(true);
      await later(RETRY_MAX_MS * 4);
      expect(x.made).toHaveLength(MOST + 1);
      expect(again.states.at(-1)).toBe(state);
      x.live()[0]?.set('failed');
      own.stopped?.righted();
      await later(0);
      expect(x.live().filter((l) => l.machineId === id)).toHaveLength(1);
      expect(again.states.at(-1)).toBe('waiting');
    },
  );

  it('goes back to a machine Lock stopped it for once a pane of it has opened', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    await later(START_MS);
    x.made[0]?.set('failed', { lock: 'clock' });
    x.setPanes([x.pane(new FakeLink(A.machine_id, 'trm_1', 'open'))]);
    expect(x.made[0]?.stopped).toBeNull();
    x.setPanes([]);
    await later(0);
    expect(x.live()).toHaveLength(1);
  });

  it('tries again by itself where Lock had no answer from the machine', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    await later(START_MS);
    x.made[0]?.set('failed', { lock: 'silent' });
    await later(RETRY_MS);
    expect(x.made).toHaveLength(2);
  });

  it('waits for nothing of Lock after the sign-in ended', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    await later(START_MS);
    x.made[0]?.set('failed', { lock: 'unlock' });
    expect(x.made[0]?.stopped).not.toBeNull();
    x.signOut();
    expect(x.made[0]?.stopped).toBeNull();
  });

  it('says that a machine could not be reached until a try comes to something else', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    x.made[0]?.set('connecting');
    x.made[0]?.set('failed');
    await later(RETRY_MS);
    x.made[1]?.set('connecting');
    expect(a.states).toEqual(['waiting', 'failed']);
    // Gone and back: what was found out is no longer of it.
    x.made[1]?.set('failed');
    x.setMachines([[{ ...A, online: false }, [aTerminal('1')]]]);
    x.setMachines([[A, [aTerminal('1')]]]);
    await later(0);
    expect(a.states.at(-1)).toBe('waiting');
  });

  it('asks its own connection anew once another attempt of it is open', async () => {
    const x = channels([[A, [aTerminal('1')]]]);
    const a = asker();
    x.c.ask(A.machine_id, 'sessions', a.a);
    await later(START_MS);
    const own = x.made[0] as FakeLink;
    own.set('open');
    own.say(LIST);
    own.set('connecting');
    expect(own.asked.size).toBe(0);
    expect(a.states.at(-1)).toBe('waiting');
    own.set('open');
    own.say(LIST);
    expect(a).toMatchObject({ states: ['waiting', 'open', 'waiting', 'open'], said: ['list', 'list'] });
  });

  it('gives up its own connections while a pane needs the relay, and makes them again after', async () => {
    const x = channels([
      [A, [aTerminal('1')]],
      [B, [aTerminal('2')]],
    ]);
    x.c.ask(A.machine_id, 'sessions', asker().a);
    await later(START_MS);
    x.made[0]?.set('open');
    const pane = new FakeLink(B.machine_id, 'trm_2', 'connecting');
    x.setPanes([x.pane(pane)]);
    expect(x.live()).toHaveLength(1);
    pane.set('connecting', { needsRelay: true });
    expect(x.live()).toHaveLength(0);
    await later(RETRY_MS);
    expect(x.made).toHaveLength(1);
    pane.set('open', { needsRelay: true });
    await later(0);
    expect(x.live()).toHaveLength(1);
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
    // The first of them again, once it may be running after all.
    await later(1);
    expect(x.made.map((l) => l.terminal)).toEqual(['trm_1', 'trm_2', 'trm_1']);
    expect(x.live()).toHaveLength(1);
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

  it.each<[string, (x: ReturnType<typeof channels>, stop: () => void) => void]>([
    ['whose list nobody asks for any more', (_, stop) => stop()],
    ['whose try fails', (x) => x.live().at(-1)?.set('failed')],
    ['a pane opens on', (x) => x.setPanes([x.pane(new FakeLink('m_last', 'trm_1', 'open'))])],
  ])('gives the place of a later machine %s to an earlier one at the limit', async (_, free) => {
    const all = [
      ...Array.from({ length: MOST }, (_, i) => aMachine(`m${i}`)),
      { ...A, machine_id: 'm_last' },
    ];
    const x = channels(all.map((m) => [m, [aTerminal('1')]]));
    const first = asker();
    const stops = all.map((m, i) => x.c.ask(m.machine_id, 'sessions', i === 0 ? first.a : asker().a));
    await later(START_MS);
    x.made[0]?.set('failed');
    await later(0);
    for (const l of x.live()) l.set('open');
    await later(RETRY_MS);
    expect([first.states.at(-1), x.live().length]).toEqual(['limit', MOST]);
    free(x, () => stops.at(-1)?.());
    await later(0);
    expect(first.states.at(-1)).not.toBe('limit');
    expect(x.live()).toHaveLength(MOST);
    expect(x.live().at(-1)?.machineId).toBe(all[0]?.machine_id);
  });

  // The rule every way out of a round keeps: what is to be done later has a timer or a change to
  // wait for, so a look that nothing called for finds nothing to do.
  it('leaves nothing that only another look would find', async () => {
    const ms = Array.from({ length: MOST + 2 }, (_, i) => aMachine(`m${i}`));
    for (let seed = 1; seed <= 150; seed++) {
      let n = seed;
      const draw = (below: number) => (n = (n * 48271) % 2147483647) % below;
      const x = channels([]);
      const on = ms.map(() => true);
      const list = () =>
        x.setMachines(ms.map((m, i) => [{ ...m, online: on[i] === true }, [aTerminal('1')]]));
      const stops = ms.map((m) => x.c.ask(m.machine_id, 'sessions', asker().a));
      const did: string[] = [];
      const link = () => x.live()[draw(MOST)];
      const steps: Record<string, () => void> = {
        open: () => link()?.set('open'),
        fail: () => link()?.set('failed'),
        lose: () => link()?.set('connecting'),
        end: () => link()?.say({ s: 'ended' }),
        lock: () => link()?.set('failed', { lock: 'unlock' }),
        unlock: () => x.made.forEach((l) => l.stopped?.righted()),
        away: () => {
          const i = draw(ms.length);
          on[i] = on[i] !== true;
          list();
        },
        ask: () => {
          const i = draw(ms.length);
          stops[i]?.();
          if (draw(2) === 0) stops[i] = x.c.ask(ms[i]?.machine_id ?? '', 'sessions', asker().a);
        },
        pane: () =>
          x.setPanes(
            draw(2) === 0
              ? []
              : [x.pane(new FakeLink(ms[draw(ms.length)]?.machine_id ?? '', 'trm_1', 'open'))],
          ),
        relay: () => {
          const pane = new FakeLink(ms[0]?.machine_id ?? '', 'trm_1');
          pane.set('connecting', { needsRelay: true });
          x.setPanes([x.pane(pane)]);
        },
        hide: () => setVisible(false),
        show: () => setVisible(true),
      };
      list();
      for (let i = 0; i < 40; i++) {
        const step = Object.keys(steps)[draw(Object.keys(steps).length)] ?? '';
        const wait = [0, 1000, START_MS, RETRY_MS, ENDED_MS][draw(5)] ?? 0;
        did.push(`${step} ${wait}`);
        steps[step]?.();
        await later(wait);
        const made = x.made.length;
        expect(x.live().length).toBeLessThanOrEqual(MOST);
        list();
        await later(0);
        expect(x.made.length, `seed ${seed}: ${did.join(', ')}`).toBe(made);
      }
      x.c.close();
      setVisible(true);
    }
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
