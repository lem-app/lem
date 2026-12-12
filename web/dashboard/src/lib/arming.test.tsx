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
import { useLayoutEffect, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ARM_MS, NOT_READY, useArming } from './arming';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function Armed({ shown, run }: { shown: string; run: () => void }) {
  const { armed, guard } = useArming(shown);
  return (
    <button type="button" aria-disabled={!armed} data-arm="go" onClick={guard('go', run)}>
      {shown}
    </button>
  );
}

/**
 * A press and click the moment the new content is committed: a parent's
 * layout effect runs after its children's layout effects and before any
 * passive effect, which is the gap a passive disarm would leave.
 */
function ClickOnCommit({ shown, run }: { shown: string; run: () => void }) {
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const b = document.querySelector('[data-arm="go"]');
    if (b === null) return;
    fireEvent.pointerDown(b);
    fireEvent.click(b, { detail: 1 });
  }, [shown]);
  return <Armed shown={shown} run={run} />;
}

describe('arming (ADR-0003 §7, ADR-0014 §6)', () => {
  it('[secure] new content disarms in the commit that shows it: no click lands before the wait (S3-1)', () => {
    const run = vi.fn();
    const { rerender } = render(<ClickOnCommit shown="Alice's grafana" run={run} />);
    act(() => vi.advanceTimersByTime(ARM_MS));
    expect(screen.getByRole('button').getAttribute('aria-disabled')).toBe('false');
    rerender(<ClickOnCommit shown="Mallory's grafana" run={run} />);
    expect(run, '[secure] a click landed on content shown for less than the wait').not.toHaveBeenCalled();
    expect(screen.getByRole('button').getAttribute('aria-disabled')).toBe('true');
    // The wait over, it takes a click on what it shows now.
    act(() => vi.advanceTimersByTime(ARM_MS));
    fireEvent.pointerDown(screen.getByRole('button'));
    fireEvent.click(screen.getByRole('button'), { detail: 1 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a press it does not take says so until it arms, and the next one counts', () => {
    const run = vi.fn();
    render(<Said run={run} />);
    const b = () => screen.getByRole('button');
    // Pressed before the wait is over: not taken, and the label says why.
    fireEvent.pointerDown(b());
    fireEvent.click(b(), { detail: 1 });
    expect(run).not.toHaveBeenCalled();
    expect(shownLabel(b()), 'a refused press said nothing').toBe(NOT_READY);
    expect(screen.getByRole('button', { name: NOT_READY })).toBe(b());
    act(() => vi.advanceTimersByTime(ARM_MS - 1));
    expect(shownLabel(b())).toBe(NOT_READY);
    act(() => vi.advanceTimersByTime(1));
    expect(shownLabel(b())).toBe('Open');
    fireEvent.pointerDown(b());
    fireEvent.click(b(), { detail: 1 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(shownLabel(b())).toBe('Open');
    expect(screen.getByRole('button', { name: 'Open' })).toBe(b());
  });

  it('[secure] a refused press resizes no button: both labels stay in its one grid cell, the unused one invisible and unnamed (S2-A)', () => {
    render(<Said run={vi.fn()} />);
    const b = () => screen.getByRole('button');
    const cells = () => Array.from(b().querySelectorAll<HTMLElement>('.inline-grid > span'));
    const check = (shown: string, hidden: string) => {
      const [first, second, ...rest] = cells();
      expect(rest).toEqual([]);
      for (const c of [first, second]) {
        expect(c?.className, '[secure] the labels are not stacked in one cell').toContain(
          'col-start-1 row-start-1',
        );
      }
      const on = cells().find((c) => c.textContent === shown);
      const off = cells().find((c) => c.textContent === hidden);
      expect(on?.classList.contains('invisible')).toBe(false);
      expect(on?.getAttribute('aria-hidden')).toBe(null);
      expect(off, `[secure] "${hidden}" is not kept in the cell, so the button resizes`).toBeDefined();
      expect(off?.classList.contains('invisible')).toBe(true);
      expect(off?.getAttribute('aria-hidden')).toBe('true');
    };
    check('Open', NOT_READY);
    fireEvent.pointerDown(b());
    fireEvent.click(b(), { detail: 1 });
    check(NOT_READY, 'Open');
    act(() => vi.advanceTimersByTime(ARM_MS));
    check('Open', NOT_READY);
  });

  it('[secure] a refusal restarts the wait: a relabelled button is not armed until ARM_MS after it (S2-A)', () => {
    const run = vi.fn();
    render(<Said run={run} />);
    const b = () => screen.getByRole('button');
    // A click with no press (detail 0, no key) before the wait is over:
    // refused, and nothing else restarts the wait.
    act(() => vi.advanceTimersByTime(ARM_MS / 2));
    fireEvent.click(b(), { detail: 0 });
    expect(run).not.toHaveBeenCalled();
    expect(shownLabel(b())).toBe(NOT_READY);
    // Past the first wait's end: still disarmed, the relabel began a new one.
    act(() => vi.advanceTimersByTime(ARM_MS / 2 + 100));
    expect(
      b().getAttribute('aria-disabled'),
      '[secure] the relabelled button armed on the wait begun before it',
    ).toBe('true');
    fireEvent.click(b(), { detail: 0 });
    expect(
      run,
      '[secure] a click landed on a button relabelled less than the wait before',
    ).not.toHaveBeenCalled();
  });
});

describe('one rule, one timer: the arm and the label move together, at 1.5 s', () => {
  /** What the button shows and whether it takes a click, as one reading. */
  const reading = () => {
    const b = screen.getByRole('button');
    return { label: shownLabel(b), armed: b.getAttribute('aria-disabled') === 'false' };
  };
  /** Steps the clock 10 ms at a time until the button arms: at every step
   * its label and its arm agree, and it arms no sooner than `atLeast`. */
  const armsWithItsLabel = (atLeast: number) => {
    let t = 0;
    for (; t <= 4000; t += 10) {
      const r = reading();
      if (r.label === NOT_READY || r.armed) {
        expect(
          r.armed,
          `[secure] at ${t} ms the button ${r.armed ? 'is armed' : 'is not armed'} while it says "${r.label ?? ''}"`,
        ).toBe(r.label !== NOT_READY);
      }
      if (r.armed) break;
      act(() => vi.advanceTimersByTime(10));
    }
    expect(t, '[secure] the button armed sooner than the rule').toBeGreaterThanOrEqual(atLeast);
    expect(reading()).toEqual({ label: 'Open', armed: true });
  };
  /** A whole click on the button: the press begins on it. */
  const click = () => {
    fireEvent.pointerDown(screen.getByRole('button'));
    fireEvent.click(screen.getByRole('button'), { detail: 1 });
  };

  const triggers: [string, (rerender: (shown: string) => void) => void][] = [
    ['what it shows changing', (rerender) => rerender('Mallory')],
    ['the page getting the focus', () => fireEvent.focus(window)],
    ['the page losing the focus', () => fireEvent.blur(window)],
    ['a visibility change', () => fireEvent(document, new Event('visibilitychange'))],
    ['a press elsewhere', () => fireEvent.pointerDown(document.body)],
    ['a key', () => fireEvent.keyDown(document.body, { key: 'a' })],
  ];

  it('[secure] a click 1.0 s after the page shows does nothing; then it arms as its label says so', () => {
    const run = vi.fn();
    render(<Said run={run} />);
    act(() => vi.advanceTimersByTime(1000));
    expect(reading().armed, '[secure] armed 1.0 s after the page showed').toBe(false);
    click();
    expect(run, '[secure] a click 1.0 s after the page showed was taken').not.toHaveBeenCalled();
    expect(reading()).toEqual({ label: NOT_READY, armed: false });
    // The refusal is a re-arm: 1.5 s from it, the label and the arm, together.
    armsWithItsLabel(1500);
    click();
    expect(run).toHaveBeenCalledTimes(1);
  });

  for (const [name, trigger] of triggers) {
    it(`[secure] after ${name}: a click 1.0 s later does nothing, and the arm comes with the label`, () => {
      const run = vi.fn();
      const { rerender } = render(<Said run={run} shown="Alice" />);
      act(() => vi.advanceTimersByTime(2000));
      expect(reading()).toEqual({ label: 'Open', armed: true });
      act(() => trigger((shown) => rerender(<Said run={run} shown={shown} />)));
      expect(reading().armed, `[secure] still armed after ${name}`).toBe(false);
      act(() => vi.advanceTimersByTime(1000));
      expect(reading().armed, `[secure] armed 1.0 s after ${name}`).toBe(false);
      click();
      expect(run, `[secure] a click 1.0 s after ${name} was taken`).not.toHaveBeenCalled();
      armsWithItsLabel(1500);
      click();
      expect(run).toHaveBeenCalledTimes(1);
    });
  }

  it('[secure] a refusal with no press (a click no pointer made) waits the same 1.5 s, label and arm together', () => {
    const run = vi.fn();
    render(<Said run={run} />);
    act(() => vi.advanceTimersByTime(500));
    fireEvent.click(screen.getByRole('button'), { detail: 0 });
    expect(run).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.click(screen.getByRole('button'), { detail: 0 });
    expect(run, '[secure] a click 1.0 s after a refusal was taken').not.toHaveBeenCalled();
    armsWithItsLabel(1500);
  });
});

/** The label the button shows (the other is kept, invisible, for its width). */
function shownLabel(b: HTMLElement): string | null {
  const said = b.querySelector('[data-said]')?.getAttribute('data-said');
  return b.querySelector(`[data-say="${said === 'refused' ? 'refused' : 'label'}"]`)?.textContent ?? null;
}

function Said({ run, shown = '' }: { run: () => void; shown?: string }) {
  const { armed, guard, say } = useArming(shown);
  return (
    <button type="button" aria-disabled={!armed} data-arm="go" onClick={guard('go', run)}>
      {say('go', 'Open')}
    </button>
  );
}
