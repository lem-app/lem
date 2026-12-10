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

// The gesture of a drag (review of #305, S3-1 to S3-3).

import { afterEach, describe, expect, it, vi } from 'vitest';
import { dragPhase, mayGiveBack, startsGesture, track } from './drag';

const ptr = (type: string, pointerId: number): Event => {
  const e = new Event(type, { bubbles: true });
  Object.defineProperty(e, 'pointerId', { value: pointerId });
  return e;
};

describe('track', () => {
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const s of stops.splice(0)) s();
  });
  const start = (pointerId: number) => {
    const g = { move: vi.fn(), end: vi.fn() };
    stops.push(track(pointerId, g));
    return g;
  };

  it('[secure] follows its own pointer only: another pointer’s moves and release change nothing', () => {
    const g = start(1);
    window.dispatchEvent(ptr('pointermove', 2));
    window.dispatchEvent(ptr('pointerup', 2));
    window.dispatchEvent(ptr('pointercancel', 2));
    expect(g.move).not.toHaveBeenCalled();
    expect(g.end).not.toHaveBeenCalled();
    window.dispatchEvent(ptr('pointermove', 1));
    window.dispatchEvent(ptr('pointerup', 1));
    expect(g.move).toHaveBeenCalledTimes(1);
    expect(g.end).toHaveBeenCalledTimes(1);
    expect(g.end.mock.calls[0]?.[0]).toBe(true);
  });

  it('[secure] the handle losing the pointer (unmounted mid-press) gives the gesture up: nothing applied, once', () => {
    const g = start(1);
    window.dispatchEvent(ptr('lostpointercapture', 2));
    expect(g.end).not.toHaveBeenCalled();
    // Fired at the document when the handle leaves it.
    document.dispatchEvent(ptr('lostpointercapture', 1));
    expect(g.end).toHaveBeenCalledTimes(1);
    expect(g.end.mock.calls[0]?.[0]).toBe(false);
    // A later release anywhere applies nothing.
    window.dispatchEvent(ptr('pointerup', 1));
    expect(g.end).toHaveBeenCalledTimes(1);
  });

  it('a stop (the view unmounting) gives it up; a second gesture gives up the first', () => {
    const a = start(1);
    const b = start(2);
    expect(a.end).toHaveBeenCalledTimes(1);
    expect(a.end.mock.calls[0]?.[0]).toBe(false);
    stops[stops.length - 1]?.();
    expect(b.end).toHaveBeenCalledTimes(1);
    expect(b.end.mock.calls[0]?.[0]).toBe(false);
    window.dispatchEvent(ptr('pointerup', 2));
    expect(b.end).toHaveBeenCalledTimes(1);
  });
});

describe('one gesture at a time (review of #305, V-S3-2)', () => {
  it('[secure] a second gesture gives up the first before its own press: the phase and the hold stay its own', () => {
    let holds = 0;
    const hold = (on: boolean) => {
      holds += on ? 1 : -1;
    };
    const stops = [track(1, { move: vi.fn(), end: vi.fn(), hold })];
    expect(dragPhase()).toBe('press');
    expect(holds).toBe(1);
    // A second primary pointer (a finger beside the mouse) presses a handle.
    stops.push(track(2, { move: vi.fn(), end: vi.fn(), hold }));
    expect(dragPhase(), 'the first gesture’s end cleared the second’s phase').toBe('press');
    expect(holds, 'the first gesture’s end released the second’s hold').toBe(1);
    window.dispatchEvent(ptr('pointerup', 2));
    expect(dragPhase()).toBe(null);
    expect(holds).toBe(0);
    for (const s of stops) s();
    expect(holds).toBe(0);
  });
});

describe('startsGesture', () => {
  it('the primary pointer’s main button only: a second finger starts nothing', () => {
    expect(startsGesture({ button: 0, isPrimary: true })).toBe(true);
    expect(startsGesture({ button: 0, isPrimary: false })).toBe(false);
    expect(startsGesture({ button: 2, isPrimary: true })).toBe(false);
  });
});

describe('mayGiveBack', () => {
  const ok = { had: 't1', shown: ['t1', 't2'], ended: false, markThen: 3, markNow: 3 };
  it('[secure] the keys go back only to a frame still shown, with access, and no change of no act of the user’s meanwhile', () => {
    expect(mayGiveBack(ok)).toBe(true);
    expect(mayGiveBack({ ...ok, had: null })).toBe(false);
    expect(mayGiveBack({ ...ok, shown: ['t2'] })).toBe(false);
    expect(mayGiveBack({ ...ok, ended: true })).toBe(false);
    expect(mayGiveBack({ ...ok, markNow: 4 })).toBe(false);
  });
});
