// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOUBLE_PRESS_MS, useUnseenPress } from './unseen-press';

const run = vi.fn();
let now = 0;

function Bar({ seen }: { seen: boolean }) {
  const bar = useRef<HTMLSpanElement>(null);
  const ofUnseenPress = useUnseenPress(seen, bar);
  return (
    <span
      ref={bar}
      onClickCapture={(e) => {
        if (ofUnseenPress(e)) e.stopPropagation();
      }}
    >
      <button type="button" onClick={run}>
        Close
      </button>
    </span>
  );
}

function send(type: string, at: number, init: MouseEventInit & { pointerType?: string } = {}) {
  const { pointerType, ...rest } = init;
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, ...rest });
  Object.defineProperty(e, 'timeStamp', { value: at });
  if (pointerType !== undefined) Object.defineProperty(e, 'pointerType', { value: pointerType });
  fireEvent(screen.getByRole('button'), e);
}
const down = (at: number, pointerType = 'touch') => send('pointerdown', at, { pointerType, buttons: 1 });
const up = (at: number, pointerType = 'touch') => send('pointerup', at, { pointerType });
const click = (at: number, detail = 1) => send('click', at, { detail });
function tap(at: number, pointerType = 'touch') {
  down(at, pointerType);
  up(at + 10, pointerType);
  click(at + 10);
}

describe('a press made before the controls were in sight', () => {
  let show: (seen: boolean) => void;
  beforeEach(() => {
    now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const r = render(<Bar seen={false} />);
    show = (seen) => r.rerender(<Bar seen={seen} />);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    run.mockReset();
  });

  it.each(['touch', 'pen'])(
    '%s: neither the press that shows them nor a double one’s second is a control’s',
    (type) => {
      down(990, type);
      show(true);
      up(1010, type);
      click(1010);
      tap(1000 + DOUBLE_PRESS_MS - 1, type);
      expect(run).not.toHaveBeenCalled();
      // The one before it, though it did nothing, starts no new wait.
      tap(1000 + DOUBLE_PRESS_MS, type);
      expect(run).toHaveBeenCalledTimes(1);
    },
  );

  it('is judged by when it was made, not by when a busy page hears of it', () => {
    show(true);
    now = 5000;
    tap(1171);
    expect(run).not.toHaveBeenCalled();
  });

  it.each(['mouse', 'pen'])('%s that hovers: a press as soon as they are in sight is a control’s', (type) => {
    send('pointermove', 995, { pointerType: type, buttons: 0 });
    show(true);
    tap(1020, type);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the keyboard', 0],
    ['a screen reader', 1],
  ])('a click of %s, which has no press, is not taken for the finger’s before it', (_, detail) => {
    down(990);
    show(true);
    up(1010);
    click(1010 + DOUBLE_PRESS_MS, detail);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
