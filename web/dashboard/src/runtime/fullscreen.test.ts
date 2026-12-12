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

import { describe, expect, it, vi } from 'vitest';
import type { AppItem, TerminalItem } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import { FullscreenLayer, keyboardLockOf, type FullscreenDoc, type KeyboardLock } from './fullscreen';
import { Workspaces } from './workspace';

// The connection itself is not under test: a frame is made, nothing dials.
vi.mock('./connection', () => ({
  ResourceConnection: class {
    close = vi.fn();
  },
}));
vi.mock('@lem/runtime/lem-label.js', () => ({
  resourceOrigin: async () => 'https://rexample.u.lem.test',
  originCore: async () => 'example',
}));

class FakeDoc implements FullscreenDoc {
  fullscreenEnabled = true;
  fullscreenElement: Element | null = null;
  private fns = new Set<() => void>();
  exitFullscreen = vi.fn(async () => this.set(null));
  addEventListener(_t: 'fullscreenchange', fn: () => void) {
    this.fns.add(fn);
  }
  removeEventListener(_t: 'fullscreenchange', fn: () => void) {
    this.fns.delete(fn);
  }
  set(el: Element | null) {
    this.fullscreenElement = el;
    for (const fn of this.fns) fn();
  }
  get listening() {
    return this.fns.size;
  }
}

function element(doc: FakeDoc, refuse = false): HTMLElement {
  const el = document.createElement('section');
  el.requestFullscreen = vi.fn(async () => {
    if (refuse) throw new TypeError('Permissions check failed');
    doc.set(el);
  });
  return el;
}

const keyboard = (): KeyboardLock & { lock: ReturnType<typeof vi.fn>; unlock: ReturnType<typeof vi.fn> } => ({
  lock: vi.fn(async () => {}),
  unlock: vi.fn(),
});

describe('FullscreenLayer', () => {
  it('puts the element in fullscreen, then locks Escape to the page', async () => {
    const doc = new FakeDoc();
    const kb = keyboard();
    const layer = new FullscreenLayer(doc, kb);
    const el = element(doc);
    expect(await layer.enter(el)).toBe(true);
    expect(el.requestFullscreen).toHaveBeenCalledWith({ navigationUI: 'hide' });
    expect(kb.lock).toHaveBeenCalledWith(['Escape']);
    expect(layer.active).toBe(true);
  });

  it('without Keyboard Lock (Firefox, Safari) it still enters', async () => {
    const doc = new FakeDoc();
    const layer = new FullscreenLayer(doc, null);
    expect(await layer.enter(element(doc))).toBe(true);
    expect(layer.active).toBe(true);
  });

  it('a refused request (no user activation, a policy) is false, and locks nothing', async () => {
    const doc = new FakeDoc();
    const kb = keyboard();
    const layer = new FullscreenLayer(doc, kb);
    expect(await layer.enter(element(doc, true))).toBe(false);
    expect(kb.lock).not.toHaveBeenCalled();
    expect(layer.active).toBe(false);
  });

  it('where element fullscreen is not offered (iPhone Safari) it never asks', async () => {
    const doc = new FakeDoc();
    doc.fullscreenEnabled = false;
    const layer = new FullscreenLayer(doc, keyboard());
    const el = element(doc);
    expect(layer.supported).toBe(false);
    expect(await layer.enter(el)).toBe(false);
    expect(el.requestFullscreen).not.toHaveBeenCalled();
  });

  it('exit unlocks and leaves fullscreen; leaving it any other way unlocks too', async () => {
    const doc = new FakeDoc();
    const kb = keyboard();
    const layer = new FullscreenLayer(doc, kb);
    const seen = vi.fn();
    const off = layer.subscribe(seen);
    await layer.enter(element(doc));
    await layer.exit();
    expect(doc.exitFullscreen).toHaveBeenCalledTimes(1);
    expect(kb.unlock).toHaveBeenCalledTimes(1);
    expect(layer.active).toBe(false);

    // The user holds Escape (or presses F11): the browser leaves fullscreen.
    await layer.enter(element(doc));
    doc.set(null);
    expect(kb.unlock).toHaveBeenCalledTimes(2);
    expect(layer.active).toBe(false);
    expect(seen).toHaveBeenCalled();
    off();
    expect(doc.listening).toBe(0);
  });

  it("exit does not touch another element's fullscreen", async () => {
    const doc = new FakeDoc();
    const layer = new FullscreenLayer(doc, keyboard());
    doc.set(document.createElement('video'));
    await layer.exit();
    expect(doc.exitFullscreen).not.toHaveBeenCalled();
  });

  it('keyboardLockOf finds lock() and unlock(), or nothing', () => {
    expect(keyboardLockOf({} as Navigator)).toBeNull();
    // Brave: navigator.keyboard is null, not absent (this threw on load).
    expect(keyboardLockOf({ keyboard: null } as unknown as Navigator)).toBeNull();
    expect(keyboardLockOf({ keyboard: { getLayoutMap() {} } } as unknown as Navigator)).toBeNull();
    const kb = keyboard();
    expect(keyboardLockOf({ keyboard: kb } as unknown as Navigator)).toBe(kb);
  });
});

const CFG = {
  cpOrigin: 'https://app.lem.test',
  originSuffix: 'u.lem.test',
  originPort: '',
  build: 'b',
} as unknown as DashboardConfig;

const TERM: TerminalItem = {
  ref: { kind: 'terminal', id: 'trm_1' },
  label: 'shell',
  created_at: 0,
  updated_at: 0,
  state: 'running',
  attached: 0,
};
const APP: AppItem = {
  ref: { kind: 'app', id: 'app_1' },
  label: 'web',
  created_at: 0,
  updated_at: 0,
  upstream: { kind: 'loopback', port: 8080, family: 'v4' },
  published: true,
  reachability: 'reachable',
};

async function twoTabs() {
  const ws = new Workspaces(CFG, {} as never, {} as never, 'u_1', null, { panes: false });
  const t = await ws.open('m_1', 'alpha', TERM);
  const a = await ws.open('m_1', 'alpha', APP);
  return { ws, t, a };
}

describe('Workspace full screen', () => {
  it('shows one tab full screen, and restores the layout as it was', async () => {
    const { ws, t, a } = await twoTabs();
    ws.setLayout('split');
    ws.setFocus(1);
    ws.show(t);
    const before = ws.snapshot;
    expect(before.panes).toEqual([a, t]);
    ws.maximize(t);
    expect(ws.snapshot.full).toBe(t);
    expect(ws.snapshot.panes).toEqual(before.panes);
    ws.restore();
    expect(ws.snapshot.full).toBeNull();
    expect(ws.snapshot.layout).toBe('split');
    expect(ws.snapshot.panes).toEqual(before.panes);
  });

  it('a tab in no pane goes into the focused pane first', async () => {
    const { ws, t, a } = await twoTabs();
    expect(ws.snapshot.panes[0]).toBe(a);
    ws.maximize(t);
    expect(ws.snapshot.panes[0]).toBe(t);
    expect(ws.snapshot.full).toBe(t);
  });

  it('follows the tab shown, and ends when its tab closes', async () => {
    const { ws, t, a } = await twoTabs();
    ws.maximize(a);
    ws.show(t);
    expect(ws.snapshot.full).toBe(t);
    ws.close(a);
    expect(ws.snapshot.full).toBe(t);
    ws.close(t);
    expect(ws.snapshot.full).toBeNull();
  });

  it('ends on sign-out, and an unknown tab is no full screen', async () => {
    const { ws, t } = await twoTabs();
    ws.maximize('tab-99');
    expect(ws.snapshot.full).toBeNull();
    ws.maximize(t);
    ws.closeAll();
    expect(ws.snapshot.full).toBeNull();
    expect(ws.snapshot.tabs).toEqual([]);
  });
});
