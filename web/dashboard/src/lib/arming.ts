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

// A button takes nothing until ARM_MS after the page is visible, focused and quiet, and only a
// press begun on it while armed counts:
// a site that opens the page under repeated clicks or keys lands nothing. A click with no press
// (assistive technology) is taken
// once armed: the dashboard is never framed. Arm and label change in one update from one timer,
// never two.

import {
  createElement,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';

export const ARM_MS = 1500;
export const NOT_READY = 'Not ready yet';

const ready = (): boolean => document.visibilityState === 'visible' && document.hasFocus();

const armOf = (el: Element | null): string | null =>
  el?.closest('[data-arm]')?.getAttribute('data-arm') ?? null;

type Arm = { armed: boolean; refused: string | null };

export function useArming(shown = ''): {
  armed: boolean;
  guard: (name: string, run: () => void) => (e: MouseEvent) => void;
  say: (name: string, label: ReactNode) => ReactNode;
} {
  const [{ armed, refused }, setArm] = useState<Arm>({ armed: false, refused: null });
  const armedNow = useRef(false);
  const pressed = useRef<string | null>(null);
  const keyed = useRef<string | null>(null);
  const restart = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    // Disarmed in a layout effect, in the same commit as the new content: a press in a passive
    // effect's gap
    // would count on content shown for less than the wait.
    pressed.current = null;
    keyed.current = null;
    let timer = 0;
    const wait = () => {
      armedNow.current = false;
      setArm((a) => (a.armed ? { ...a, armed: false } : a));
      window.clearTimeout(timer);
      if (!ready()) return;
      timer = window.setTimeout(() => {
        armedNow.current = true;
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
      // detail 0: a click no pointer made (a key's, or assistive technology's): the key's press,
      // else armed.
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
      // Both labels in one cell, so the button keeps its width and nothing beside it slides under
      // the pointer.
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
