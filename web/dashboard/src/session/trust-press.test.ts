// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leavePage } from '@/lib/sharing';
import { stepUpFrom, takeTrip } from './step-up';
import { pressHolds, pressTrust } from './trust-press';

const HERE = { session_id: 'sd_a', step_up_fresh: true, short_session: { ends_at: 1_800_000_000_000 } };

let to: ReturnType<typeof vi.fn<(url: string) => void>>;
beforeEach(() => {
  sessionStorage.clear();
  to = vi.fn();
  vi.spyOn(leavePage, 'to').mockImplementation(to);
});
afterEach(() => {
  vi.restoreAllMocks();
  history.replaceState(null, '', '/');
});

function comeBack() {
  const url = new URL(to.mock.calls.at(-1)?.[0] ?? '', location.origin);
  history.replaceState(null, '', url.searchParams.get('return_to'));
  const trip = takeTrip(sessionStorage);
  if (trip === null) throw new Error('no trip');
  return trip;
}
const pressed = () => {
  expect(pressTrust(sessionStorage, HERE, '/')).toBe(true);
  return comeBack();
};

describe('a press on Trust', () => {
  it('holds in the session it was made in, after a step-up, in a browser that is not trusted yet', () => {
    const trip = pressed();
    expect(pressHolds(trip, HERE)).toBe(true);
    expect(pressHolds(trip, { ...HERE, session_id: 'sd_b' })).toBe(false);
    expect(pressHolds(trip, { ...HERE, step_up_fresh: false })).toBe(false);
    expect(pressHolds(trip, { session_id: 'sd_a', step_up_fresh: true })).toBe(false);
  });

  it('is not made by a step-up for something else', () => {
    stepUpFrom(sessionStorage, '/?share=resume');
    const trip = comeBack();
    expect(pressHolds(trip, HERE)).toBe(false);
    expect(pressHolds(trip, { ...HERE, session_id: undefined })).toBe(false);
  });

  it.each([
    [10 * 60_000 - 1, true],
    [10 * 60_000, false],
    [-1, false],
  ])('%i ms later: %s', (later, good) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const trip = pressed();
    clock.mockReturnValue(now + later);
    expect(pressHolds(trip, HERE)).toBe(good);
  });

  it('goes nowhere where it cannot be kept', () => {
    expect(pressTrust(null, HERE, '/')).toBe(false);
    expect(pressTrust(sessionStorage, {}, '/')).toBe(false);
    expect(to).not.toHaveBeenCalled();
  });
});
