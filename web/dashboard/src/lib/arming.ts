// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A button takes nothing until ARM_MS after the page is visible, focused and quiet, and only a
// press begun on it while armed counts, or Enter in a field that carries its name:
// a site that opens the page under repeated clicks or keys lands nothing. A click with no press
// (assistive technology) is taken
// once armed: the dashboard is never framed. Arm and label change in one update from one timer,
// never two.

import {
  createElement,
  useCallback,
  useEffect,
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

// held: nothing arms while it is true, e.g. while part of what the click consents to is out of
// view; the wait starts when it turns false.
// field: the button whose name a field carries. Once the page has had its quiet, filling that field in
// does not start the wait again: a person types a name and then presses.
export function useArming(
  shown = '',
  held = false,
  field: string | null = null,
): {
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
      if (held || !ready()) return;
      timer = window.setTimeout(() => {
        armedNow.current = true;
        setArm({ armed: true, refused: null });
      }, ARM_MS);
    };
    restart.current = wait;
    const fillsIn = (e: Event): boolean =>
      armedNow.current && field !== null && e.target instanceof HTMLInputElement && armOf(e.target) === field;
    const onPointer = (e: PointerEvent) => {
      pressed.current = armedNow.current ? armOf(e.target instanceof Element ? e.target : null) : null;
      keyed.current = null;
      if (!fillsIn(e)) wait();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && fillsIn(e)) return;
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
  }, [shown, held, field]);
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

// Whether a scrolling box has been seen to its end: at once when it fits, else once it has been
// scrolled there. A click on what the box names must not count on a part the user never had in
// view. Starts over when the content changes.
export function useSeenToEnd<T extends HTMLElement>(
  content: string | null,
): {
  ref: (el: T | null) => void;
  seen: boolean;
} {
  const [el, setEl] = useState<T | null>(null);
  const [seen, setSeen] = useState<{ content: string | null; seen: boolean }>({ content, seen: false });
  const now = seen.content === content && seen.seen;
  useEffect(() => {
    if (el === null || content === null) return;
    const check = () => {
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) setSeen({ content, seen: true });
    };
    check();
    el.addEventListener('scroll', check, { passive: true });
    const sized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check);
    sized?.observe(el);
    return () => {
      el.removeEventListener('scroll', check);
      sized?.disconnect();
    };
  }, [el, content]);
  return { ref: setEl, seen: content === null || now };
}

// Whether an element is in the window: a pane that is not shown stays mounted, and what it asks
// has not been seen.
export function useOnScreen<T extends HTMLElement>(): { ref: (el: T | null) => void; on: boolean } {
  const [el, setEl] = useState<T | null>(null);
  const [on, setOn] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (el === null || typeof IntersectionObserver === 'undefined') return;
    const seen = new IntersectionObserver((all) => setOn(all[all.length - 1]?.isIntersecting === true));
    seen.observe(el);
    return () => seen.disconnect();
  }, [el]);
  return { ref: setEl, on };
}
