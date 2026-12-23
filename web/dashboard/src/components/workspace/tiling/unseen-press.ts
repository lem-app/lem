// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A finger has no hover: its press on a pane is what shows the pane's controls, before that press's
// own click comes and before a double tap's second press. Neither is meant for the control it then
// lands on, so the press decides, wherever it began: its click is no control's unless they had been
// in sight for DOUBLE_PRESS_MS when it went down.

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

// The longest that systems take two presses for a double one.
export const DOUBLE_PRESS_MS = 500;

/** Whether a click is that of a press made before the controls were in sight. */
export function useUnseenPress(
  seen: boolean,
  bar: RefObject<HTMLElement | null>,
): (click: { timeStamp: number }) => boolean {
  const was = useRef(seen);
  const since = useRef(seen ? -Infinity : Infinity);
  const unseen = useRef(false);
  const released = useRef(-Infinity);
  const penHovers = useRef(false);
  useLayoutEffect(() => {
    if (was.current === seen) return;
    was.current = seen;
    since.current = seen ? performance.now() : Infinity;
  }, [seen]);
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'pen' && e.buttons === 0) penHovers.current = true;
    };
    const onDown = (e: PointerEvent) => {
      const noHover = e.pointerType === 'touch' || (e.pointerType === 'pen' && !penHovers.current);
      const byKeys = !was.current && bar.current?.querySelector(':focus-visible') != null;
      // The event's own time: it can have waited for the page's thread.
      unseen.current = noHover && !byKeys && e.timeStamp - since.current < DOUBLE_PRESS_MS;
    };
    const onUp = (e: PointerEvent) => {
      released.current = e.timeStamp;
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointerup', onUp, true);
    return () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointerup', onUp, true);
    };
  }, [bar]);
  // The keyboard's click, or a screen reader's, has no press: it is not the last one's.
  return (click) => unseen.current && click.timeStamp - released.current < DOUBLE_PRESS_MS;
}
