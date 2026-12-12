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

/**
 * Armed buttons (ADR-0003 §7's rule for the copy question, which ADR-0014
 * §6 applies to the own-tab confirm page): a button takes nothing until
 * ARM_MS after the later of the page becoming visible and focused and the
 * last press anywhere (a pointer press or a key). A click counts only when
 * its press began on that button while armed; a key's click, only when the
 * Enter or Space that made it went down on that button while armed. So a
 * site that opens the page under a double-click, or under keys pressed
 * again and again, lands nothing on it.
 *
 * Stated deviation from ADR-0003 §7: a click with no press at all (detail
 * 0, and no Enter or Space went down: assistive technology's activation,
 * which presses nothing) is taken once the button is armed. Such a click
 * cannot come from another site: the dashboard is never framed
 * (frame-ancestors 'none', COOP same-origin), and a key pressed before the
 * button armed disarms it and is not the press that counts.
 *
 * What the page shows is part of the wait: when `shown` changes (names or a
 * role arriving after the page appeared), the button disarms and the wait
 * starts again, so a click aimed at the page before cannot land on what it
 * became. It disarms in a layout effect, in the same commit as the new
 * content: a passive effect runs a frame or more later, and a press in
 * that gap would count on content shown for less than the wait (PR #252
 * review, S3-1).
 *
 * A press it does not take says so: the button's label reads NOT_READY
 * until the button arms, so a person whose press was too early sees why
 * nothing happened and presses again once it says its label. The refusal
 * starts the wait again (it changes what the page shows), and the wait's
 * end both arms the button and gives it its label back, in one state
 * update from one timer: the label never says NOT_READY on an armed button
 * nor its own label on a refused, unarmed one. (Two timers, one arming at
 * 800 ms and one ending the label at 1500 ms, let an armed button say
 * NOT_READY, then disarmed it again under its own label.) The relabel moves
 * nothing (PR #260 review, S2-A): say() stacks both labels in one grid
 * cell, the unused one invisible and aria-hidden, so the button keeps its
 * width in either and no button beside it slides under the pointer.
 *
 * Mark each armed button with data-arm="<name>", wrap its onClick in
 * guard(name, run), and its label in say(name, label).
 */

import {
  createElement,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';

/** The one wait, for every way the button disarms (a refusal included). */
export const ARM_MS = 1500;
export const NOT_READY = 'Not ready yet';

/** The page is shown and has the focus: the wait can start. */
const ready = (): boolean => document.visibilityState === 'visible' && document.hasFocus();

const armOf = (el: Element | null): string | null =>
  el?.closest('[data-arm]')?.getAttribute('data-arm') ?? null;

/** Armed, and the button whose press was refused since it last armed: one
 * state, so the label and the arm change in the same render. */
type Arm = { armed: boolean; refused: string | null };

export function useArming(shown = ''): {
  armed: boolean;
  guard: (name: string, run: () => void) => (e: MouseEvent) => void;
  say: (name: string, label: ReactNode) => ReactNode;
} {
  const [{ armed, refused }, setArm] = useState<Arm>({ armed: false, refused: null });
  // The same, for the listeners (no render between a press and its click).
  const armedNow = useRef(false);
  /** The armed button a pointer press began on, if armed as it began. */
  const pressed = useRef<string | null>(null);
  /** The armed button an Enter or Space went down on, if armed then. */
  const keyed = useRef<string | null>(null);
  /** Disarms and starts the wait again: the effect's own, for guard. */
  const restart = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    // What the page shows changed (or it first showed): a press begun
    // before counts for nothing on what the page is now.
    pressed.current = null;
    keyed.current = null;
    let timer = 0;
    const wait = () => {
      armedNow.current = false;
      setArm((a) => (a.armed ? { ...a, armed: false } : a));
      window.clearTimeout(timer);
      if (!ready()) return; // focus or visibility starts it again
      timer = window.setTimeout(() => {
        armedNow.current = true;
        // The one place it arms; a refusal's label ends with it.
        setArm({ armed: true, refused: null });
      }, ARM_MS);
    };
    restart.current = wait;
    const onPointer = (e: PointerEvent) => {
      pressed.current = armedNow.current ? armOf(e.target instanceof Element ? e.target : null) : null;
      keyed.current = null;
      wait();
    };
    const onKey = (e: KeyboardEvent) => {
      const activates = e.key === 'Enter' || e.key === ' ';
      keyed.current = armedNow.current && activates && !e.repeat ? armOf(document.activeElement) : null;
      pressed.current = null;
      wait();
    };
    wait();
    // In this order: a press is judged, then the wait starts again.
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('visibilitychange', wait);
    window.addEventListener('blur', wait);
    window.addEventListener('focus', wait);
    return () => {
      restart.current = () => {};
      window.clearTimeout(timer);
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('visibilitychange', wait);
      window.removeEventListener('blur', wait);
      window.removeEventListener('focus', wait);
    };
  }, [shown]);
  const guard = useCallback(
    (name: string, run: () => void) => (e: MouseEvent) => {
      // detail 0: a click no pointer made (a key's, or assistive
      // technology's, which presses nothing): the key's press, else armed
      // (the stated deviation above).
      const ok =
        e.detail === 0
          ? keyed.current === name || (keyed.current === null && armedNow.current)
          : pressed.current === name;
      pressed.current = null;
      keyed.current = null;
      if (ok) {
        run();
        return;
      }
      // Refused: it says so until it arms, and the relabel changes what the
      // page shows, so the wait starts again from it.
      setArm({ armed: false, refused: name });
      restart.current();
    },
    [],
  );
  const say = useCallback(
    (name: string, label: ReactNode): ReactNode => {
      const no = refused === name;
      // Both in one cell: the cell is as wide as the wider, whichever shows.
      const cell = (hidden: boolean, text: ReactNode, key: string) =>
        createElement(
          'span',
          {
            key,
            className: `col-start-1 row-start-1 justify-self-center${hidden ? ' invisible' : ''}`,
            'aria-hidden': hidden || undefined,
            'data-say': key,
          },
          text,
        );
      return createElement(
        'span',
        { className: 'inline-grid', 'data-said': no ? 'refused' : 'label' },
        cell(no, label, 'label'),
        cell(!no, NOT_READY, 'refused'),
      );
    },
    [refused],
  );
  return { armed, guard, say };
}
