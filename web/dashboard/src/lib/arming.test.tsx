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
import { ARM_MS, NOT_READY, REFUSED_MS, useArming } from './arming';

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

  it('a press it does not take says so, briefly, and the next one counts', () => {
    const run = vi.fn();
    render(<Said run={run} />);
    const b = () => screen.getByRole('button');
    // Pressed before the wait is over: not taken, and the label says why.
    fireEvent.pointerDown(b());
    fireEvent.click(b(), { detail: 1 });
    expect(run).not.toHaveBeenCalled();
    expect(b().textContent, 'a refused press said nothing').toBe(NOT_READY);
    act(() => vi.advanceTimersByTime(REFUSED_MS));
    expect(b().textContent).toBe('Open');
    fireEvent.pointerDown(b());
    fireEvent.click(b(), { detail: 1 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(b().textContent).toBe('Open');
  });
});

function Said({ run }: { run: () => void }) {
  const { armed, guard, say } = useArming();
  return (
    <button type="button" aria-disabled={!armed} data-arm="go" onClick={guard('go', run)}>
      {say('go', 'Open')}
    </button>
  );
}
