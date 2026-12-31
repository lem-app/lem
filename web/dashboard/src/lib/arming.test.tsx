// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

// A parent's layout effect runs after its children's and before any passive
// effect: the gap a passive disarm would leave a click in.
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

describe('arming', () => {
  it('new content disarms in the commit that shows it: no click lands before the wait', () => {
    const run = vi.fn();
    const { rerender } = render(<ClickOnCommit shown="Alice's grafana" run={run} />);
    act(() => vi.advanceTimersByTime(ARM_MS));
    expect(screen.getByRole('button').getAttribute('aria-disabled')).toBe('false');
    rerender(<ClickOnCommit shown="Mallory's grafana" run={run} />);
    expect(run, 'a click landed on content shown for less than the wait').not.toHaveBeenCalled();
    expect(screen.getByRole('button').getAttribute('aria-disabled')).toBe('true');
    act(() => vi.advanceTimersByTime(ARM_MS));
    fireEvent.pointerDown(screen.getByRole('button'));
    fireEvent.click(screen.getByRole('button'), { detail: 1 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a press it does not take says so until it arms, and the next one counts', () => {
    const run = vi.fn();
    render(<Said run={run} />);
    const b = () => screen.getByRole('button');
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

  it('a refused press resizes no button: both labels stay in its one grid cell, the unused one invisible and unnamed', () => {
    render(<Said run={vi.fn()} />);
    const b = () => screen.getByRole('button');
    const cells = () => Array.from(b().querySelectorAll<HTMLElement>('.inline-grid > span'));
    const check = (shown: string, hidden: string) => {
      const [first, second, ...rest] = cells();
      expect(rest).toEqual([]);
      for (const c of [first, second]) {
        expect(c?.className, 'the labels are not stacked in one cell').toContain('col-start-1 row-start-1');
      }
      const on = cells().find((c) => c.textContent === shown);
      const off = cells().find((c) => c.textContent === hidden);
      expect(on?.classList.contains('invisible')).toBe(false);
      expect(on?.getAttribute('aria-hidden')).toBe(null);
      expect(off, `"${hidden}" is not kept in the cell, so the button resizes`).toBeDefined();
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

  it('a refusal restarts the wait: a relabelled button is not armed until ARM_MS after it', () => {
    const run = vi.fn();
    render(<Said run={run} />);
    const b = () => screen.getByRole('button');
    // No press and no key, so only the refusal itself can restart the wait.
    act(() => vi.advanceTimersByTime(ARM_MS / 2));
    fireEvent.click(b(), { detail: 0 });
    expect(run).not.toHaveBeenCalled();
    expect(shownLabel(b())).toBe(NOT_READY);
    act(() => vi.advanceTimersByTime(ARM_MS / 2 + 100));
    expect(b().getAttribute('aria-disabled'), 'the relabelled button armed on the wait begun before it').toBe(
      'true',
    );
    fireEvent.click(b(), { detail: 0 });
    expect(run, 'a click landed on a button relabelled less than the wait before').not.toHaveBeenCalled();
  });
});

describe('one rule, one timer: the arm and the label move together, at 1.5 s', () => {
  const reading = () => {
    const b = screen.getByRole('button');
    return { label: shownLabel(b), armed: b.getAttribute('aria-disabled') === 'false' };
  };
  const armsWithItsLabel = (atLeast: number) => {
    let t = 0;
    for (; t <= 4000; t += 10) {
      const r = reading();
      if (r.label === NOT_READY || r.armed) {
        expect(
          r.armed,
          `at ${t} ms the button ${r.armed ? 'is armed' : 'is not armed'} while it says "${r.label ?? ''}"`,
        ).toBe(r.label !== NOT_READY);
      }
      if (r.armed) break;
      act(() => vi.advanceTimersByTime(10));
    }
    expect(t, 'the button armed sooner than the rule').toBeGreaterThanOrEqual(atLeast);
    expect(reading()).toEqual({ label: 'Open', armed: true });
  };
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

  it('a click 1.0 s after the page shows does nothing; then it arms as its label says so', () => {
    const run = vi.fn();
    render(<Said run={run} />);
    act(() => vi.advanceTimersByTime(1000));
    expect(reading().armed, 'armed 1.0 s after the page showed').toBe(false);
    click();
    expect(run, 'a click 1.0 s after the page showed was taken').not.toHaveBeenCalled();
    expect(reading()).toEqual({ label: NOT_READY, armed: false });
    // The refusal restarts the wait.
    armsWithItsLabel(1500);
    click();
    expect(run).toHaveBeenCalledTimes(1);
  });

  for (const [name, trigger] of triggers) {
    it(`after ${name}: a click 1.0 s later does nothing, and the arm comes with the label`, () => {
      const run = vi.fn();
      const { rerender } = render(<Said run={run} shown="Alice" />);
      act(() => vi.advanceTimersByTime(2000));
      expect(reading()).toEqual({ label: 'Open', armed: true });
      act(() => trigger((shown) => rerender(<Said run={run} shown={shown} />)));
      expect(reading().armed, `still armed after ${name}`).toBe(false);
      act(() => vi.advanceTimersByTime(1000));
      expect(reading().armed, `armed 1.0 s after ${name}`).toBe(false);
      click();
      expect(run, `a click 1.0 s after ${name} was taken`).not.toHaveBeenCalled();
      armsWithItsLabel(1500);
      click();
      expect(run).toHaveBeenCalledTimes(1);
    });
  }

  it('a refusal with no press (a click no pointer made) waits the same 1.5 s, label and arm together', () => {
    const run = vi.fn();
    render(<Said run={run} />);
    act(() => vi.advanceTimersByTime(500));
    fireEvent.click(screen.getByRole('button'), { detail: 0 });
    expect(run).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.click(screen.getByRole('button'), { detail: 0 });
    expect(run, 'a click 1.0 s after a refusal was taken').not.toHaveBeenCalled();
    armsWithItsLabel(1500);
  });
});

describe('the one field a person fills in and then presses', () => {
  function Form({ run, field = 'go' }: { run: () => void; field?: string | null }) {
    const { armed, guard, say } = useArming('', false, field);
    return (
      <>
        <input aria-label="name" data-arm="go" />
        <input aria-label="another" data-arm="other" />
        <input aria-label="none" />
        <textarea aria-label="not an input" data-arm="go" />
        <button type="button" aria-disabled={!armed} data-arm="go" onClick={guard('go', run)}>
          {say('go', 'Go')}
        </button>
      </>
    );
  }
  const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  const armed = () => screen.getByRole('button').getAttribute('aria-disabled') === 'false';
  const use = (el: HTMLElement) => {
    fireEvent.pointerDown(el);
    fireEvent.keyDown(el, { key: 'x' });
  };
  // As a browser: Enter in a field clicks the form's button.
  const enter = (el: HTMLElement, repeat = false) => {
    el.focus();
    fireEvent.keyDown(el, { key: 'Enter', repeat });
    fireEvent.click(screen.getByRole('button'), { detail: 0 });
  };

  it('once armed, filling it in leaves the button armed', () => {
    render(<Form run={vi.fn()} />);
    wait(ARM_MS);
    use(screen.getByLabelText('name'));
    expect(armed()).toBe(true);
  });

  it('before the page had its quiet it is as any other: taps and typing with no pause arm nothing', () => {
    const run = vi.fn();
    render(<Form run={run} />);
    const name = screen.getByLabelText('name');
    for (const again of [() => fireEvent.pointerDown(name), () => fireEvent.keyDown(name, { key: 'x' })]) {
      for (let t = 0; t < 2 * ARM_MS; t += 100) {
        again();
        wait(100);
      }
      expect(armed()).toBe(false);
    }
    enter(name);
    expect(run).not.toHaveBeenCalled();
  });

  it('Enter in it is a press: once, not held down, and the wait starts again', () => {
    const run = vi.fn();
    render(<Form run={run} />);
    const name = screen.getByLabelText('name');
    wait(ARM_MS);
    enter(name, true);
    expect(run, 'a key held down was taken').not.toHaveBeenCalled();
    wait(ARM_MS);
    enter(name);
    expect(run).toHaveBeenCalledTimes(1);
    expect(armed()).toBe(false);
    enter(name);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(['another', 'none', 'not an input'])('no other field has it: %s', (label) => {
    render(<Form run={vi.fn()} />);
    wait(ARM_MS);
    use(screen.getByLabelText(label));
    expect(armed()).toBe(false);
    wait(ARM_MS);
    fireEvent.pointerDown(screen.getByLabelText(label));
    expect(armed()).toBe(false);
  });

  it('nor has it where none was asked for', () => {
    render(<Form run={vi.fn()} field={null} />);
    for (const label of ['name', 'none']) {
      wait(ARM_MS);
      use(screen.getByLabelText(label));
      expect(armed()).toBe(false);
    }
  });

  it('only the name on the Add card asks for it', () => {
    const files = import.meta.glob<string>(['/src/**/*.tsx', '!/src/**/*.test.tsx'], {
      query: '?raw',
      import: 'default',
      eager: true,
    });
    const at = (re: RegExp) => Object.entries(files).flatMap(([f, s]) => Array.from(s.matchAll(re), () => f));
    expect(at(/<(?:Input|input|Textarea|textarea)\b(?:(?!\/>).)*?data-arm=/gs)).toEqual([
      '/src/components/AddForm.tsx',
    ]);
    expect(at(/useArming\((?:[^()]|\([^()]*\))*,(?:[^(),]|\([^()]*\))*,\s*[^\s)]/g)).toEqual([
      '/src/components/AddForm.tsx',
    ]);
  });
});

// The other label is kept in the DOM, invisible, for the button's width.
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
