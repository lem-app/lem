// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceView } from '@/components/WorkspaceView';
import type { DashboardConfig } from '@/lib/config';
import { Workspaces, type Tab } from '@/runtime/workspace';
import { ToastStore } from '@/lib/toasts';
import { GIVE_MS, HUSH_MS, LAND_MS, POLL_MS, SWALLOW_MS } from '@/runtime/focus-guard';
import { leaf, split, type Layout } from '@/runtime/layout/model';
import { wid } from '@/test-layout';
import { ARM_MS as STILL_ARM_MS } from './StillLoading';
import { FrameHost } from '@/runtime/frame-host';
import { fakeClock, list, renderSignedIn } from '@/test-utils';
import { share } from '@/test-sharing';
import { CFG, ALPHA, MINTED, SHELL, BUILD, NEXT, WEB, fake, el, classes, open } from '@/test-workspace';
import { made, create } from '@/test-fake-conn';

vi.mock('@/runtime/connection', async () => ({
  ResourceConnection: (await import('@/test-fake-conn')).FakeConn,
}));
vi.mock('@/components/dialogs/create', async () => {
  const { create } = await import('@/test-fake-conn');
  return { useCreateResource: () => create };
});
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

beforeEach(() => {
  localStorage.clear();
  made.length = 0;
  create.mockReset();
  history.replaceState(null, '', '/workspace');
});
afterEach(cleanup);

describe('The focus guard (runtime/focus-guard.ts) in the workspace', () => {
  // While set, frames' inits are held back: a frame up seconds after its open.
  let held: (() => void)[] | null = null;
  // Like the real frames, a frame answers D's focus by taking the keys itself
  // in a task of its own.
  beforeEach(() => {
    // The guard times its windows on performance.now(), so that is faked too.
    fakeClock(['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date']);
    held = null;
    const post = FrameHost.prototype.post;
    vi.spyOn(FrameHost.prototype, 'post').mockImplementation(function (this: FrameHost, msg) {
      if (msg.t === 'init' && held !== null) {
        held.push(() => post.call(this, msg));
        return;
      }
      post.call(this, msg);
      if (msg.t === 'focus') setTimeout(() => this.el.focus(), 0);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const down = (target: Element) =>
    act(() => {
      target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    });
  const up = (target: Element) =>
    act(() => {
      target.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    });
  const press = (target: Element) => {
    down(target);
    up(target);
  };

  // Away: the user is on another page of the dashboard, the workspace kept behind it.
  let away: () => void = () => {};
  function Page() {
    const [visible, setVisible] = useState(true);
    away = () => setVisible(false);
    return <WorkspaceView visible={visible} />;
  }

  // shell left, web right, build not shown; shell has the keys.
  async function typing(panes = true) {
    const toasts = new ToastStore();
    const ws = new Workspaces(CFG as unknown as DashboardConfig, {} as never, {} as never, 'u_1', undefined, {
      panes,
    });
    // The panes layout keeps only panes on a machine ID of the minted form.
    const m = panes ? MINTED : ALPHA;
    renderSignedIn(<Page />, {
      api: {
        machines: async () => ({ machines: [m] }),
        resources: async (id: string) => list(id, [SHELL, BUILD, WEB, NEXT]),
      },
      lem: { workspace: ws },
      toasts,
    });
    const shell = await open(ws, SHELL, m);
    const build = await open(ws, BUILD, m);
    act(() => ws.show(shell.id));
    if (panes) {
      // build went to a workspace of its own; the empty pane beside shell takes web.
      act(() => {
        ws.splitPane(shell.id, 'right');
      });
    } else {
      act(() => ws.setLayout('split'));
      act(() => ws.setFocus(1));
    }
    const web = await open(ws, WEB, m);
    await wait(POLL_MS * 3);
    press(cover(shell));
    await wait(POLL_MS * 3);
    return { ws, shell, build, web, toasts };
  }
  const slotOf = (t: Tab) => screen.getByTestId(`slot-${t.ref.id}`);
  const cover = (t: Tab) => screen.getByTestId(`cover-${t.ref.id}`);
  const region = () => screen.getByRole('region', { name: 'Workspace' });

  it('only the frame the dashboard gave the keys is uncovered; a press on a cover gives them', async () => {
    const { shell, web } = await typing();
    expect(document.activeElement).toBe(el(shell));
    expect(slotOf(shell).getAttribute('data-keys'), 'the ring is not where the keys are').toBe('true');
    expect(screen.queryByTestId(`cover-${shell.ref.id}`), 'the frame with the keys is covered').toBeNull();
    expect(cover(web)).toBeTruthy();
    expect(classes(el(web).parentElement as Element), 'a covered frame takes the pointer').toContain(
      'pointer-events-none',
    );
    expect(classes(el(shell).parentElement as Element)).not.toContain('pointer-events-none');
    press(cover(web));
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    expect(slotOf(web).getAttribute('data-keys')).toBe('true');
    expect(cover(shell)).toBeTruthy();
    expect(screen.queryByTestId('toast')).toBeNull();
  });

  it('a covered frame is out of the accessibility tree until given the keys; its Type in is the way in', async () => {
    const { shell, web } = await typing();
    const hidden = (t: Tab) => (el(t).parentElement as Element).getAttribute('aria-hidden');
    // A screen reader activating inside a covered frame would count as the
    // frame taking the keys: a strike.
    expect(hidden(web), 'a covered frame is in the accessibility tree').toBe('true');
    expect(hidden(shell), 'the frame with the keys is out of the accessibility tree').toBeNull();
    act(() =>
      within(slotOf(web))
        .getByRole('button', { name: /^Type in / })
        .click(),
    );
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    expect(hidden(web), 'the frame given the keys stayed out of the accessibility tree').toBeNull();
    expect(hidden(shell), 'a covered frame is in the accessibility tree').toBe('true');
  });

  it('the cover stays for the rest of a press: its mousedown cannot give the Workspace the keys', async () => {
    const { shell, web } = await typing();
    down(cover(web));
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    expect(screen.queryByTestId(`cover-${web.ref.id}`), 'the cover went mid-press').not.toBeNull();
    up(screen.getByTestId(`cover-${web.ref.id}`));
    await wait(POLL_MS);
    expect(screen.queryByTestId(`cover-${web.ref.id}`)).toBeNull();
    expect(cover(shell)).toBeTruthy();
  });

  it('a press on a cover has no mouse events: a tap’s, after its pointerup, cannot give the Workspace the keys', async () => {
    const { web } = await typing();
    const e = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
    act(() => {
      cover(web).dispatchEvent(e);
    });
    expect(e.defaultPrevented).toBe(true);
    up(screen.getByTestId(`cover-${web.ref.id}`));
    await wait(POLL_MS * 3);
  });

  // jsdom has no PointerEvent.
  const touch = (target: Element, type: string, x: number, y: number, { id = 7, primary = true } = {}) =>
    act(() => {
      const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
      Object.defineProperty(e, 'pointerType', { value: 'touch' });
      Object.defineProperty(e, 'pointerId', { value: id });
      Object.defineProperty(e, 'isPrimary', { value: primary });
      target.dispatchEvent(e);
    });
  // jsdom lays nothing out: web's cover at 0-100, shell's at 100-200.
  const placeCovers = (web: Tab, shell: Tab) => {
    const at = (left: number) => ({
      left,
      right: left + 100,
      top: 0,
      bottom: 100,
      x: left,
      y: 0,
      width: 100,
      height: 100,
    });
    for (const [t, left] of [
      [web, 0],
      [shell, 100],
    ] as const) {
      const c = screen.queryByTestId(`cover-${t.ref.id}`);
      if (c !== null) vi.spyOn(c, 'getBoundingClientRect').mockReturnValue(at(left) as DOMRect);
    }
  };

  it('a touch on a cover gives the keys on its lift, the user activation (iOS moves none at the press)', async () => {
    const { shell, web } = await typing();
    placeCovers(web, shell);
    touch(cover(web), 'pointerdown', 50, 50);
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'given at the press, before any user activation').toBe(el(shell));
    expect(cover(web)).toBeTruthy();
    touch(cover(web), 'pointerup', 52, 51);
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    expect(screen.queryByTestId(`cover-${web.ref.id}`)).toBeNull();
  });

  it('a touch gives only the pane it began and ended on, as a tap: not across, off, by a second finger, cancelled or dragged', async () => {
    const { shell, web } = await typing();
    act(() => region().focus());
    await wait(POLL_MS * 3);
    placeCovers(web, shell);
    const none = async (what: string) => {
      await wait(POLL_MS * 3);
      expect(document.activeElement, `${what} gave a pane the keys`).toBe(region());
    };
    touch(cover(web), 'pointerdown', 50, 50);
    touch(cover(shell), 'pointerup', 150, 50);
    await none('a touch begun on one cover and lifted on another');
    touch(cover(web), 'pointerdown', 50, 50);
    touch(cover(web), 'pointerup', 50, 140);
    await none('a lift outside the cover');
    touch(cover(web), 'pointerdown', 50, 50, { id: 8, primary: false });
    touch(cover(web), 'pointerup', 50, 50, { id: 8, primary: false });
    await none('a second finger');
    touch(cover(web), 'pointerdown', 50, 50);
    touch(cover(web), 'pointercancel', 50, 50);
    touch(cover(web), 'pointerup', 50, 50);
    await none('a cancelled touch (a scroll, a pinch)');
    touch(cover(web), 'pointerdown', 10, 50);
    touch(cover(web), 'pointerup', 80, 50);
    await none('a drag across the cover');
    touch(cover(web), 'pointerdown', 50, 50);
    touch(cover(web), 'pointermove', 50, 90);
    touch(cover(web), 'pointermove', 50, 50);
    touch(cover(web), 'pointerup', 50, 50);
    await none('a scroll that ended where it began');
    touch(cover(web), 'pointerup', 50, 50, { id: 9 });
    await none('a lift alone');
    touch(cover(web), 'pointerdown', 50, 50);
    touch(cover(web), 'pointerup', 50, 50);
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
  });

  it('the tab the user opens or picks gets the keys', async () => {
    const { ws, web } = await typing();
    act(() => ws.show(web.id));
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    expect(screen.queryByTestId('toast')).toBeNull();
  });

  it('a shown app that takes the keys loses them to the Workspace, and is named in a note that stays', async () => {
    const { shell, web, toasts } = await typing();
    act(() => el(web).focus());
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'the keys stayed in the app').toBe(region());
    expect(toasts.getSnapshot()[0]?.sticky, 'the note goes before the user has read it').toBe(true);
    expect(slotOf(shell).getAttribute('data-keys')).toBeNull();
    expect(cover(shell)).toBeTruthy();
    const note = screen.getByTestId('toast');
    expect(note.textContent).toContain(
      'The keyboard went to your app "web" on "alpha" without a click from you. Lem took it back. Click "shell" to type there again.',
    );
    act(() => el(web).focus());
    await wait(POLL_MS * 3);
    expect(screen.getAllByTestId('toast')).toHaveLength(1);
    fireEvent.click(within(note).getByRole('button', { name: 'Close tab' }));
    expect(screen.queryByTestId(`tab-${web.ref.id}`)).toBeNull();
    expect(screen.getByTestId(`tab-${shell.ref.id}`)).toBeTruthy();
  });

  it('a pane not shown that takes the keys loses them at once', async () => {
    const { build } = await typing();
    // Past the window in which a late landing from its hide is forgiven.
    await wait(LAND_MS);
    act(() => el(build).focus());
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'the hidden terminal kept the keys').toBe(region());
  });

  it('a terminal the keys are pushed into is not blamed, closed or paused', async () => {
    const { ws, shell, web } = await typing();
    press(cover(web));
    await wait(POLL_MS * 3);
    for (let i = 0; i < 4; i++) {
      act(() => el(shell).focus());
      await wait(POLL_MS * 3);
      expect(document.activeElement).toBe(region());
      press(cover(web));
      await wait(POLL_MS * 3);
    }
    expect(
      ws.snapshot.tabs.some((t) => t.id === shell.id),
      'the terminal was closed',
    ).toBe(true);
    expect(screen.getAllByTestId('toast').map((t) => t.querySelector('p')?.textContent)).toEqual([
      'The keyboard was moved to your terminal "shell" on "alpha" without a click from you. Lem took it back. Click "web" to type there again.',
    ]);
  });

  it('an app’s third time in 10 minutes closes its tab, with a note that says it received the keys', async () => {
    const { ws, web } = await typing();
    for (let i = 0; i < 3; i++) {
      act(() => el(web).focus());
      await wait(POLL_MS * 3);
      expect(document.activeElement).toBe(region());
    }
    expect(
      ws.snapshot.tabs.some((t) => t.id === web.id),
      'the app that kept receiving the keys is still open',
    ).toBe(false);
    expect(screen.getAllByTestId('toast').map((t) => t.querySelector('p')?.textContent)).toEqual([
      'Lem closed your app "web" on "alpha": it kept receiving the keyboard without a click from you.',
    ]);
  });

  it('the user’s own give ends the one an open was waiting to make', async () => {
    const { ws, shell, web } = await typing();
    const gave = vi.spyOn(ws, 'gaveKeys');
    press(cover(web));
    expect(gave, 'a press left an open’s give waiting').toHaveBeenCalled();
    await wait(POLL_MS * 3);
    gave.mockClear();
    press(cover(shell));
    await wait(POLL_MS * 3);
    fireEvent.click(screen.getByRole('button', { name: 'Type in web on alpha' }));
    expect(gave, 'Type in left an open’s give waiting').toHaveBeenCalled();
  });

  it('a new tab’s frame up late does not pull the keys out of a field of the dashboard’s the user went to meanwhile', async () => {
    const { ws } = await typing();
    const dropped = vi.spyOn(ws, 'dropKeys');
    held = [];
    const next = await open(ws, NEXT);
    await wait(POLL_MS * 3);
    const field = document.createElement('input');
    document.body.append(field);
    act(() => field.focus());
    expect(dropped, 'the open’s give still waits for the tab to be drawn').toHaveBeenCalled();
    const up = held;
    held = null;
    for (const go of up) act(go);
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'the frame up late took the keys from the field').toBe(field);
    expect(el(next)).not.toBe(document.activeElement);
  });

  it('a new tab left for another page before its frame is up: the frame, up late, is not given the keys', async () => {
    const { ws } = await typing();
    held = [];
    const next = await open(ws, NEXT);
    await wait(POLL_MS * 3);
    act(away);
    const up = held;
    held = null;
    const post = vi.spyOn(el(next).contentWindow as Window, 'postMessage');
    for (const go of up) act(go);
    expect(up.length).toBeGreaterThan(0);
    await wait(POLL_MS * 3);
    expect(post.mock.calls.map((c) => (c[0] as unknown as { t: string }).t)).not.toContain('focus');
    expect(document.activeElement).not.toBe(el(next));
  });

  it('a menu handing the keys back to its button meanwhile: the new tab’s frame, up late, still gets them', async () => {
    const { ws } = await typing();
    held = [];
    const next = await open(ws, NEXT);
    await wait(POLL_MS * 3);
    const trigger = document.createElement('button');
    document.body.append(trigger);
    act(() => trigger.focus());
    const up = held;
    held = null;
    for (const go of up) act(go);
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(next));
  });

  it('an app pane reloaded by its "Still loading" Reload: the Reload is outside its cover and neither gives nor strikes; a press on the cover then gives the new frame the keys, and it keeps them', async () => {
    const { web, toasts } = await typing();
    const before = el(web);
    act(() => fake(web).set({ content: 'failed' }));
    const hint = screen.getByTestId('still-loading');
    const reload = within(hint).getByRole('button', { name: 'Reload' });
    expect(cover(web).contains(reload), 'Reload under the cover').toBe(false);
    expect(slotOf(web).contains(reload), 'Reload in the covered slot').toBe(false);
    expect(reload.closest('.pointer-events-auto'), 'Reload takes no press').not.toBeNull();
    await wait(STILL_ARM_MS + 50);
    press(reload);
    act(() => reload.focus());
    act(() => reload.click());
    await wait(POLL_MS * 3);
    expect(fake(web).reloadFrame).toHaveBeenCalledTimes(1);
    expect(el(web), 'the frame did not come back in a new element').not.toBe(before);
    expect(document.activeElement, 'the Reload gave the keys').toBe(reload);
    expect(toasts.getSnapshot(), 'the Reload was struck').toEqual([]);
    expect(cover(web)).toBeTruthy();
    act(() => fake(web).set({ content: 'loaded' }));
    press(cover(web));
    await wait(POLL_MS * 6);
    expect(document.activeElement, 'the reloaded frame lost the keys the user gave it').toBe(el(web));
    expect(screen.queryByTestId(`cover-${web.ref.id}`)).toBeNull();
    expect(toasts.getSnapshot(), 'the frame given the keys was struck').toEqual([]);
  });

  it('a terminal reloaded in a new element (a build mismatch at its open): a press on its cover gives it the keys, and it keeps them', async () => {
    const { shell, web, toasts } = await typing();
    press(cover(web));
    await wait(POLL_MS * 3);
    const before = el(shell);
    act(() => shell.host?.reload());
    expect(el(shell)).not.toBe(before);
    act(() =>
      shell.host?.post({
        v: 1,
        t: 'init',
        kind: 'terminal',
        user_id: 'u_1',
        machine_id: 'm',
        resource_id: 'r',
      } as never),
    );
    press(cover(shell));
    await wait(POLL_MS * 6);
    expect(document.activeElement, 'the reloaded terminal lost the keys the user gave it').toBe(el(shell));
    expect(screen.queryByTestId(`cover-${shell.ref.id}`)).toBeNull();
    expect(toasts.getSnapshot()).toEqual([]);
  });

  it('the Connection dialog opened from the pane with the keys gives them back as it closes; not from the keyboard, nor out of a field the user is in', async () => {
    const { shell } = await typing();
    // The header leads to it while something is wrong.
    act(() => fake(shell).set({ unresponsive: true }));
    const chip = () => screen.getByRole('button', { name: 'Connection: shell' });
    const closeDialog = () => {
      const d = screen.getByRole('dialog', { name: 'Connection' });
      fireEvent.click(within(d).getByRole('button', { name: 'Close' }));
    };
    expect(document.activeElement).toBe(el(shell));
    act(() => {
      fireEvent.pointerDown(chip());
      chip().focus();
      fireEvent.click(chip(), { detail: 1 });
    });
    await wait(POLL_MS * 3);
    expect(screen.getByRole('dialog', { name: 'Connection' })).toBeTruthy();
    expect(document.activeElement).not.toBe(el(shell));
    act(() => closeDialog());
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'typing does not go on in the pane after the dialog').toBe(el(shell));
    expect(screen.queryByTestId(`cover-${shell.ref.id}`)).toBeNull();
    // From the keyboard (detail 0), even after a pointerdown that found the
    // keys in the pane: the detail alone decides.
    act(() => {
      fireEvent.pointerDown(chip());
      chip().focus();
      fireEvent.click(chip(), { detail: 0 });
    });
    await wait(POLL_MS * 3);
    act(() => closeDialog());
    await wait(POLL_MS * 3);
    expect(document.activeElement).not.toBe(el(shell));
    press(cover(shell));
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(shell));
    act(() => {
      fireEvent.pointerDown(chip());
      chip().focus();
      fireEvent.click(chip(), { detail: 1 });
    });
    await wait(POLL_MS * 3);
    const field = document.createElement('input');
    document.body.append(field);
    act(() => {
      closeDialog();
      field.focus();
    });
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'the keys left the field the user went to').toBe(field);
    field.remove();
  });

  it('the Connection dialog gives the keys back only to a frame that had them by the dashboard’s give: one merely holding them at the press gets nothing', async () => {
    const { web } = await typing();
    act(() => fake(web).set({ unresponsive: true }));
    const chip = screen.getByRole('button', { name: 'Connection: web' });
    // All in one act, so the press lands before the guard's next read.
    act(() => {
      el(web).focus();
      fireEvent.pointerDown(chip);
      chip.focus();
      fireEvent.click(chip, { detail: 1 });
    });
    await wait(POLL_MS * 3);
    act(() => {
      const d = screen.getByRole('dialog', { name: 'Connection' });
      fireEvent.click(within(d).getByRole('button', { name: 'Close' }));
    });
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'a frame that took the keys itself was given them').not.toBe(el(web));
    expect(cover(web)).toBeTruthy();
  });

  it('a frame struck while its Connection dialog is open gets nothing back when it closes', async () => {
    const { web } = await typing();
    press(cover(web));
    await wait(POLL_MS * 3);
    expect(document.activeElement).toBe(el(web));
    act(() => fake(web).set({ unresponsive: true }));
    const chip = screen.getByRole('button', { name: 'Connection: web' });
    act(() => {
      fireEvent.pointerDown(chip);
      chip.focus();
      fireEvent.click(chip, { detail: 1 });
    });
    await wait(POLL_MS * 3);
    // Past GIVE_MS, so the grab cannot pass for a late answer to its own give.
    await wait(GIVE_MS);
    act(() => el(web).focus());
    await wait(POLL_MS * 3);
    expect(screen.getAllByTestId('toast')).toHaveLength(1);
    // Past the guard's HIDE_MS.
    await wait(350);
    act(() => {
      const d = screen.getByRole('dialog', { name: 'Connection' });
      fireEvent.click(within(d).getByRole('button', { name: 'Close' }));
    });
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'a frame struck since the dialog opened was given the keys').not.toBe(
      el(web),
    );
    expect(cover(web)).toBeTruthy();
  });

  it('a pane’s Type in gives its frame the keys', async () => {
    const { web } = await typing();
    fireEvent.click(screen.getByRole('button', { name: 'Type in web on alpha' }));
    await wait(POLL_MS * 3);
    expect(document.activeElement, 'Type in gave nothing').toBe(el(web));
    expect(screen.queryByTestId('toast')).toBeNull();
  });

  describe('The tiling', () => {
    // Past any swallow left over from setup, so what follows is the test's.
    const panesOn = async () => {
      const r = await typing(true);
      await wait(SWALLOW_MS);
      return r;
    };
    const twoWorkspaces = (ws: Workspaces, shell: Tab, web: Tab, build: Tab): Layout => {
      const l = ws.toLayout();
      return {
        ...l,
        workspaces: [
          {
            id: l.workspaces[0]?.id ?? wid(0),
            root: split('row', [leaf(shell.id, 5000), leaf(web.id, 5000)]),
          },
          { id: wid(9), root: leaf(build.id) },
        ],
      };
    };
    const enterOn = (name: string): KeyboardEvent => {
      const b = screen.getByRole('button', { name });
      act(() => b.focus());
      const e = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        b.dispatchEvent(e);
      });
      return e;
    };
    const line = () => screen.getByTestId('keys-line');
    const watchFrames = () => {
      const removed: Node[] = [];
      const o = new MutationObserver((rs) => rs.forEach((r) => removed.push(...r.removedNodes)));
      o.observe(screen.getByTestId('panes'), { childList: true, subtree: true });
      return () => {
        o.disconnect();
        return removed.filter(
          (n) =>
            n instanceof HTMLIFrameElement ||
            (n instanceof HTMLElement && n.querySelector('iframe') !== null),
        );
      };
    };

    it('another device’s document takes the pane with the keys away: the keys to the Workspace, the keys line says so, and Enter presses nothing for HUSH_MS', async () => {
      const { ws, shell, web, build, toasts } = await panesOn();
      expect(document.activeElement).toBe(el(shell));
      const frames = ws.snapshot.tabs.map((t) => t.host?.el);
      const gone = watchFrames();
      const l = ws.toLayout();
      act(() =>
        ws.adoptLayout({
          ...l,
          workspaces: [
            { id: l.workspaces[0]?.id ?? wid(0), root: leaf(web.id) },
            { id: wid(9), root: split('row', [leaf(shell.id, 5000), leaf(build.id, 5000)]) },
          ],
        }),
      );
      await wait(POLL_MS * 3);
      expect(document.activeElement, 'the hidden terminal kept the keys').toBe(region());
      expect(line().textContent).toBe('Keys: Workspace. "shell" on "alpha" is no longer shown.');
      expect(toasts.getSnapshot(), 'no strike: nothing the frame did').toEqual([]);
      // An Enter typed for the terminal must reach no button.
      expect(enterOn('Type in web on alpha').defaultPrevented, 'Enter pressed a D button').toBe(true);
      await wait(POLL_MS * 3);
      expect(document.activeElement).not.toBe(el(web));
      await wait(HUSH_MS);
      expect(enterOn('Type in web on alpha').defaultPrevented, 'past HUSH_MS').toBe(false);
      expect(gone(), 'a frame left the DOM').toEqual([]);
      expect(ws.snapshot.tabs.map((t) => t.host?.el)).toEqual(frames);
      expect(ws.currentWorkspace, 'another device switched the workspace').toBe(l.workspaces[0]?.id);
    });

    it('Lock cuts off the terminal with the keys: the keys to the Workspace, and Enter presses nothing for HUSH_MS, each time', async () => {
      const { shell, toasts } = await panesOn();
      const stop = (lock?: 'unlock') =>
        act(() =>
          fake(shell).set(lock === undefined ? { status: 'open', lock } : { status: 'failed', lock }),
        );
      for (const time of ['first', 'second']) {
        expect(document.activeElement, time).toBe(el(shell));
        stop('unlock');
        await wait(POLL_MS * 3);
        expect(document.activeElement, `${time}: the terminal put away kept the keys`).toBe(region());
        expect(enterOn('Type in web on alpha').defaultPrevented, `${time}: Enter pressed a button`).toBe(
          true,
        );
        await wait(HUSH_MS);
        expect(enterOn('Type in web on alpha').defaultPrevented).toBe(false);
        stop();
        await wait(POLL_MS * 3);
        expect(document.activeElement, 'it took the keys back by itself').not.toBe(el(shell));
        press(cover(shell));
        await wait(POLL_MS * 3);
      }
      expect(toasts.getSnapshot(), 'the terminal was blamed').toEqual([]);
    });

    it('a pane not shown (another workspace) is under the cover too', async () => {
      const { build } = await panesOn();
      expect(slotOf(build).classList.contains('hidden') || slotOf(build).hidden).toBe(true);
      expect(cover(build)).toBeTruthy();
    });

    it('the user’s own switch: the keys to the Workspace, no line, nothing held back; no frame moved', async () => {
      const { ws, shell, web, build, toasts } = await panesOn();
      act(() => ws.adoptLayout(twoWorkspaces(ws, shell, web, build)));
      await wait(POLL_MS * 3);
      expect(document.activeElement, 'the keys stayed where the user put them').toBe(el(shell));
      const frames = ws.snapshot.tabs.map((t) => t.host?.el);
      const gone = watchFrames();
      act(() => {
        ws.switchTo(wid(9));
      });
      await wait(POLL_MS * 3);
      expect(document.activeElement).toBe(region());
      expect(line().textContent).toBe('');
      expect(classes(screen.getByTestId(`slot-${build.ref.id}`))).not.toContain('hidden');
      expect(classes(screen.getByTestId(`slot-${shell.ref.id}`))).toContain('hidden');
      act(() => {
        ws.switchTo(ws.workspaceIds[0] ?? '');
      });
      await wait(POLL_MS * 3);
      expect(toasts.getSnapshot(), 'no strike').toEqual([]);
      expect(line().textContent).toBe('');
      expect(enterOn('Type in web on alpha').defaultPrevented).toBe(false);
      expect(gone(), 'a frame left the DOM').toEqual([]);
      expect(ws.snapshot.tabs.map((t) => t.host?.el)).toEqual(frames);
      for (const t of [shell, web, build])
        expect(el(t).parentElement?.parentElement).toBe(screen.getByTestId(`slot-${t.ref.id}`));
    });

    it.each([
      ['a workspace that is there', { workspace: wid(9) }],
      ['a new one', { newWorkspace: true }],
    ] as const)('a pane moved to %s: shown there with the keys, its frame untouched', async (_, to) => {
      const { ws, shell, web, build, toasts } = await panesOn();
      act(() => ws.adoptLayout(twoWorkspaces(ws, shell, web, build)));
      await wait(POLL_MS * 3);
      const from = ws.currentWorkspace;
      const held = ws.snapshot.tabs.map((t) => [t.conn, t.host?.el]);
      const gone = watchFrames();
      // Not the pane with the keys, so they are seen to come to it.
      act(() => expect(ws.movePane(web.id, to)).toBeNull());
      await wait(POLL_MS * 3);
      expect(ws.currentWorkspace).not.toBe(from);
      expect(ws.snapshot.tiles?.selected).toBe(web.id);
      expect(classes(slotOf(web))).not.toContain('hidden');
      expect(document.activeElement, 'the pane moved has no keys').toBe(el(web));
      expect(gone(), 'a frame left the DOM').toEqual([]);
      expect(ws.snapshot.tabs.map((t) => [t.conn, t.host?.el])).toEqual(held);
      expect(toasts.getSnapshot()).toEqual([]);
    });

    it('a share ending with the keys in its pane: the keys to the Workspace, said, and Enter held back', async () => {
      const { ws, toasts } = await panesOn();
      let id = '';
      await act(async () => {
        id = await ws.openShared(
          share({
            id: 'shr_g',
            machine_id: MINTED.machine_id,
            resource: 'trm_g',
            role: 'terminal.typist',
            state: 'active',
            owner_id: 'u_o',
            owner_name: 'Alice',
          }),
          { label: 'theirs', machine: 'their-laptop', owner: 'Alice' },
        );
      });
      const g = ws.snapshot.tabs.find((x) => x.id === id);
      if (g === undefined) throw new Error('no tab');
      await wait(POLL_MS * 3);
      if (screen.queryByTestId(`cover-${g.ref.id}`) !== null) press(cover(g));
      await wait(POLL_MS * 3);
      expect(document.activeElement).toBe(el(g));
      act(() => fake(g).set({ viewEnd: 'ended' }));
      await wait(POLL_MS * 3);
      expect(document.activeElement, 'the ended view kept the keys').toBe(region());
      expect(line().textContent).toContain('Keys: Workspace. "theirs"');
      expect(enterOn('Type in shell on alpha').defaultPrevented, 'Enter pressed a D button').toBe(true);
      expect(toasts.getSnapshot()).toEqual([]);
    });

    it('the pane with the keys is drawn apart among others, and a pane alone is not', async () => {
      const { ws, shell, web, build } = await panesOn();
      const tone = (t: Tab) =>
        screen
          .getAllByTestId('pane-head')
          .find((h) => h.getAttribute('data-pane') === t.id)
          ?.getAttribute('data-tone');
      expect(tone(shell)).toBe('active');
      expect(tone(web)).toBe('dim');
      act(() => ws.adoptLayout(twoWorkspaces(ws, shell, web, build)));
      act(() => {
        ws.switchTo(wid(9));
      });
      await wait(POLL_MS * 3);
      press(cover(build));
      await wait(POLL_MS * 3);
      expect(slotOf(build).getAttribute('data-keys')).toBe('true');
      expect(tone(build)).toBe('plain');
    });
  });
});
