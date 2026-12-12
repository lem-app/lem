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

// usePaneMode's way in (ADR-0015 §6.7): what a terminal's focus_out must
// pass, each check on its own (review of #335, S2-3 and S3).

import { act, cleanup, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FocusGuard, markGiven } from '@/runtime/focus-guard';
import { FOCUS_OUT_MAX } from '@/runtime/pane-mode';
import type { Tab, Tiles, Workspaces } from '@/runtime/workspace';
import type { PaneActions } from '../PaneHeader';
import { usePaneMode } from './pane-mode';

interface FakeTab {
  id: string;
  idle: null;
  ref: { kind: 'terminal' | 'app' };
  host: { el: HTMLIFrameElement; onFocusOut: (() => void) | null };
}

const tiles = {
  workspaces: [],
  current: { id: 'w', root: { kind: 'leaf', weight: 10000, pane: 'p' } },
  index: 0,
  selected: 'p',
  zoom: null,
} as unknown as Tiles;

const workspace = {
  shownPanes: () => ['p'],
  select: () => {},
  zoom: () => {},
  switchTo: () => true,
  snapshot: { tiles },
} as unknown as Workspaces;

const noActions = (): PaneActions => ({
  canSplit: () => false,
  split: () => {},
  zoomed: false,
  zoom: null,
  close: () => {},
  even: null,
  nudge: {},
  moveTo: [],
  moveNew: null,
  full: null,
  beside: null,
});

function Harness({ slots, section = true }: { slots: FakeTab[]; section?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const mode = usePaneMode({
    workspace,
    tiles,
    slots: slots as unknown as Tab[],
    visible: true,
    full: false,
    box,
    actionsOf: noActions,
    giveKeys: () => {},
  });
  const inner = <div ref={box} data-testid="box" data-mode={mode?.entry ?? ''} />;
  return section ? (
    <section tabIndex={-1} aria-label="Workspace">
      {inner}
    </section>
  ) : (
    <div>{inner}</div>
  );
}

let made: HTMLElement[] = [];
let stops: (() => void)[] = [];
beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});
afterEach(() => {
  for (const s of stops) s();
  stops = [];
  cleanup();
  for (const el of made) el.remove();
  made = [];
  vi.restoreAllMocks();
});

function tab(kind: 'terminal' | 'app'): FakeTab {
  const el = document.createElement('iframe');
  el.tabIndex = -1;
  document.body.append(el);
  made.push(el);
  return { id: 'p', idle: null, ref: { kind }, host: { el, onFocusOut: null } };
}

/** The Workspace's guard, holding the tab's frame. */
function guardOf(t: FakeTab): FocusGuard {
  const guard = new FocusGuard(document, {
    onStrike: () => {},
    home: () => null,
    give: () => {},
    rearm: () => {},
    userField: () => {},
  });
  stops.push(guard.start());
  guard.setFrames([{ id: t.id, el: t.host.el, kind: t.ref.kind, shown: true }]);
  return guard;
}

/** The dashboard's own give to the tab's frame, read by the guard: granted. */
function grant(guard: FocusGuard, t: FakeTab): void {
  markGiven(t.host.el);
  t.host.el.focus();
  guard.check();
  expect(guard.granted).toBe(t.id);
}

const mode = () => screen.getByTestId('box').getAttribute('data-mode');
const focusOut = (t: FakeTab) => act(() => t.host.onFocusOut?.());

describe('usePaneMode: a terminal’s focus_out', () => {
  it('[secure] a terminal holding the keys, focused and shown, but not given them by the dashboard: refused (the grant check alone)', () => {
    const t = tab('terminal');
    render(<Harness slots={[t]} />);
    // No give: the frame took the keys itself (self-focus on Firefox, WebKit).
    t.host.el.focus();
    expect(document.activeElement).toBe(t.host.el);
    focusOut(t);
    expect(mode(), '[secure] a terminal not given the keys entered pane mode').toBe('');
    // The same frame, given the keys: taken.
    grant(guardOf(t), t);
    focusOut(t);
    expect(mode()).toBe('frame');
  });

  it('[secure] an app’s pane, granted and focused, is refused by the tiling’s own kind check (FrameHost’s aside)', () => {
    const t = tab('app');
    render(<Harness slots={[t]} />);
    grant(guardOf(t), t);
    expect(t.host.onFocusOut, 'no handler at all is as good').not.toBeNull();
    focusOut(t);
    expect(mode(), '[secure] an app entered pane mode').toBe('');
  });

  it(`[secure] at most ${FOCUS_OUT_MAX} a second from one frame: the next is dropped`, () => {
    const t = tab('terminal');
    render(<Harness slots={[t]} />);
    const guard = guardOf(t);
    for (let i = 0; i < FOCUS_OUT_MAX; i++) {
      grant(guard, t);
      focusOut(t);
      expect(mode(), `#${i + 1}`).toBe('frame');
      // A press ends pane mode, the keys left in the Workspace.
      act(() => window.dispatchEvent(new Event('pointerdown')));
      expect(mode()).toBe('');
    }
    grant(guard, t);
    focusOut(t);
    expect(mode(), '[secure] the fifth focus_out in a second was taken').toBe('');
  });

  it('[secure] the keys not taken out of the frame: no pane mode', () => {
    const t = tab('terminal');
    // No Workspace region to take them to: they stay in the frame.
    render(<Harness slots={[t]} section={false} />);
    grant(guardOf(t), t);
    focusOut(t);
    expect(document.activeElement).toBe(t.host.el);
    expect(mode(), '[secure] pane mode with the keys still in the frame').toBe('');
  });
});
