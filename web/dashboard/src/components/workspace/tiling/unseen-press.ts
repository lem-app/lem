// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A finger has no hover: its press on a pane is what shows the pane's controls, before that press's
// own click comes and before a double tap's second press. Neither is meant for the control it then
// lands on, so the press decides, wherever it began: a click is no control's unless they had been in
// sight for DOUBLE_PRESS_MS when it went down.

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

// The longest that systems take two presses for a double one.
export const DOUBLE_PRESS_MS = 500;

export function useUnseenPress(seen: boolean, bar: RefObject<HTMLElement | null>): RefObject<boolean> {
  const was = useRef(seen);
  const since = useRef(seen ? -Infinity : Infinity);
  const unseen = useRef(false);
  useLayoutEffect(() => {
    if (was.current === seen) return;
    was.current = seen;
    since.current = seen ? performance.now() : Infinity;
  }, [seen]);
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const now = performance.now();
      const finger = e.pointerType === 'touch' || e.pointerType === 'pen';
      const byKeys = !was.current && bar.current?.querySelector(':focus-visible') != null;
      unseen.current = finger && !byKeys && now - since.current < DOUBLE_PRESS_MS;
      if (unseen.current && was.current) since.current = now;
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [bar]);
  return unseen;
}
