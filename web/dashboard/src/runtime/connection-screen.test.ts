// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it, vi } from 'vitest';
import type { FrameIn } from '@/api/types';
import { base, BUILD, connected, flush, refusal, setup } from '@/test-connection';
import type { FrameScreen, TerminalScreen } from './saved-screens';

const KEY = 'A'.repeat(43);
const SAVED = { at: 1, sealed: 'A'.repeat(38) };
const KEEP: FrameIn = { v: 1, t: 'screen_keep', ...SAVED };

const kept = (given: FrameScreen | null = { key: KEY, saved: SAVED }) => {
  let may = true;
  const watching = new Set<() => void>();
  return {
    open: vi.fn(() => Promise.resolve(given)),
    lets: () => may,
    keep: vi.fn<TerminalScreen['keep']>(),
    watch: (fn: () => void) => {
      watching.add(fn);
      return () => watching.delete(fn);
    },
    watching,
    shut: () => {
      may = false;
      for (const fn of [...watching]) fn();
    },
  };
};
const told = (s: Awaited<ReturnType<typeof connected>>) => s.posted.filter((m) => m.t === 'screen');
const opened = async (screen: TerminalScreen) => {
  const s = await connected(base, { screen, vectorOn: 0 });
  s.signal(base.cid, { type: 'connection.established', cid: base.cid });
  s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
  await flush();
  return s;
};

describe('the last screen of a terminal', () => {
  it('goes to its frame after init, before the machine has answered, and what the frame says goes to be kept', async () => {
    const screen = kept();
    const s = await connected(base, { screen });
    expect(s.posted.map((m) => m.t).slice(0, 2)).toEqual(['init', 'screen']);
    expect(told(s)).toEqual([{ v: 1, t: 'screen', key: KEY, saved: SAVED }]);
    expect(s.conn.snapshot.status).toBe('connecting');
    s.frame(KEEP);
    expect(screen.keep).toHaveBeenCalledWith(SAVED.at, SAVED.sealed);
    s.conn.close();
  });

  it('is not given where it may not be, at first or by the time it was read', async () => {
    const none = await connected(base, { screen: kept(null) });
    expect(told(none)).toEqual([]);
    none.conn.close();

    const screen = kept();
    screen.shut();
    const late = await connected(base, { screen });
    expect(told(late)).toEqual([]);
    late.conn.close();
  });

  it('is not given to a closed pane, and what its frame still says is not kept', async () => {
    const screen = kept();
    let give: (g: FrameScreen) => void = () => {};
    screen.open.mockReturnValue(new Promise((r) => (give = r)));
    const s = await connected(base, { screen });
    s.conn.close();
    give({ key: KEY, saved: SAVED });
    await flush();
    expect(told(s)).toEqual([]);
    s.frame(KEEP);
    expect(screen.keep).not.toHaveBeenCalled();
  });

  it('read after the live one came is not shown over it', async () => {
    const screen = kept();
    let give: (g: FrameScreen) => void = () => {};
    screen.open.mockReturnValue(new Promise((r) => (give = r)));
    const s = await opened(screen);
    give({ key: KEY, saved: SAVED });
    await flush();
    expect(told(s)).toEqual([{ v: 1, t: 'screen', key: KEY }]);
    s.conn.close();
  });

  it('is kept from the first connection on where the frame was loaded while it might not be', async () => {
    const screen = kept({ key: KEY });
    screen.open.mockResolvedValueOnce(null);
    const s = await opened(screen);
    expect(told(s)).toEqual([{ v: 1, t: 'screen', key: KEY }]);
    s.conn.close();
  });

  it('goes from sight as it may no longer be kept, until the live one is drawn, and off none that shows its own', async () => {
    const off = (s: Awaited<ReturnType<typeof connected>>) =>
      s.posted.filter((m) => m.t === 'screen_off').length;
    const up = kept();
    const s = await connected(base, { screen: up });
    up.shut();
    up.shut();
    expect(off(s)).toBe(1);
    s.conn.close();
    expect(up.watching.size).toBe(0);

    const still = kept();
    const over = await opened(still);
    over.frame({ v: 1, t: 'kept', on: true });
    still.shut();
    expect(off(over), 'connected, and nothing of it drawn yet').toBe(1);
    over.conn.close();

    const drawn = kept();
    const live = await opened(drawn);
    drawn.shut();
    expect(off(live)).toBe(0);
    live.conn.close();
  });

  it('is taken off a pane whose machine refuses, and off none that showed nothing', async () => {
    for (const [given, blanks] of [
      [{ key: KEY, saved: SAVED }, 1],
      [{ key: KEY }, 0],
    ] as const) {
      const s = setup(base, { screen: kept(given) });
      s.refuseCreate.push(refusal(404, 'not_found'));
      void s.conn.start(document.createElement('div'));
      s.frame({ v: 1, t: 'ready', build: BUILD });
      await flush();
      expect(['failed', 'closed']).toContain(s.conn.snapshot.status);
      expect(s.blanks()).toBe(blanks);
      s.conn.close();
    }
  });

  it('is taken off a page opened without a network, which still connects by itself once there is one', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const s = setup(base, { screen: kept(), autoReady: true });
    s.refuseCreate.push(new TypeError('Load failed'));
    void s.conn.start(document.createElement('div'));
    await vi.waitFor(() => expect(s.blanks()).toBe(1));
    expect(s.conn.snapshot.status).toBe('failed');
    onLine.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(s.creates).toHaveLength(2));
    expect(s.conn.snapshot.status).toBe('connecting');
    onLine.mockRestore();
    s.conn.close();
  });
});
