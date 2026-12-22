// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBar } from '@/api/types';
import type { Tab } from '@/runtime/workspace';
import { isViewKey, otherView } from '../agent-bar';
import { useViewKey } from './view-key';

const press = {
  type: 'keydown',
  isTrusted: true,
  isComposing: false,
  key: '`',
  code: 'Backquote',
  ctrlKey: true,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  repeat: false,
};

let heard: ((e: unknown) => void)[] = [];
beforeEach(() => {
  heard = [];
  // A page cannot make a trusted key event, so the listener is called with one's fields.
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation(((
    type: string,
    fn: EventListener,
    o?: AddEventListenerOptions,
  ) => {
    if (type === 'keydown') heard.push(fn as (e: unknown) => void);
    add(type, fn, o);
  }) as typeof window.addEventListener);
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(bar: AgentBar | null, over: { visible?: boolean; kind?: 'terminal' | 'app' } = {}) {
  const agentLayout = vi.fn();
  const giveKeys = vi.fn();
  const tab = {
    id: 'p',
    ref: { kind: over.kind ?? 'terminal' },
    host: { agent: () => bar, agentLayout },
  } as unknown as Tab;
  function Harness() {
    useViewKey({ visible: over.visible ?? true, tab, giveKeys });
    return null;
  }
  render(<Harness />);
  const down = (more: Partial<typeof press> = {}) => {
    const e = { ...press, ...more, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
    act(() => heard.forEach((fn) => fn(e)));
    return e.preventDefault.mock.calls.length > 0;
  };
  return { agentLayout, giveKeys, down };
}

describe('isViewKey', () => {
  it('a trusted Ctrl+` going down, by its character, and nothing near it', () => {
    expect(isViewKey(press)).toBe(true);
    for (const not of [
      { isTrusted: false },
      { type: 'keyup' },
      { isComposing: true },
      { ctrlKey: false },
      { shiftKey: true },
      { altKey: true },
      { metaKey: true },
      { key: '^' },
      { key: 'Dead' },
    ])
      expect(isViewKey({ ...press, ...not }), JSON.stringify(not)).toBe(false);
  });
});

describe('The view key, while the dashboard has the keys', () => {
  it('changes to the other view and gives its frame the keys, once for a held key', () => {
    const t = setup({ state: 'idle', layout: 'agent' });
    expect(t.down()).toBe(true);
    expect(t.agentLayout.mock.calls).toEqual([['terminal']]);
    expect(t.giveKeys.mock.calls).toEqual([['p']]);
    expect(t.down({ repeat: true }), 'a repeat reaches the page').toBe(true);
    expect(t.agentLayout).toHaveBeenCalledTimes(1);
    expect([otherView('terminal'), otherView('agent'), otherView('both')]).toEqual([
      'agent',
      'terminal',
      'terminal',
    ]);
  });

  it('is left alone where there is no view to change to', () => {
    for (const t of [
      setup(null),
      setup({ state: 'idle', layout: 'agent' }, { kind: 'app' }),
      setup({ state: 'idle', layout: 'agent' }, { visible: false }),
    ]) {
      expect(t.down()).toBe(false);
      expect(t.agentLayout).not.toHaveBeenCalled();
      cleanup();
      heard = [];
    }
  });

  it('is left to a field the user types in, and to an open dialog', () => {
    const t = setup({ state: 'idle', layout: 'agent' });
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    expect(t.down()).toBe(false);
    field.remove();
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.append(dialog);
    expect(t.down()).toBe(false);
    dialog.remove();
    expect(t.agentLayout).not.toHaveBeenCalled();
    expect(t.down()).toBe(true);
  });
});
