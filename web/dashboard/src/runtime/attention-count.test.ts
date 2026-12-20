// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it, vi } from 'vitest';
import { ActivityStore } from './activity';
import { attentionCount, TITLE, titleFor, watchAttention } from './attention-count';

const about = (tabId: string) => ({ tabId, label: 'SECRET-NAME', machine: 'SECRET-BOX' });

describe('the count in the title and on the icon', () => {
  it('counts terminals that wait on the user or finished unseen, each once, and goes when they are looked at', () => {
    let now = 1;
    const store = new ActivityStore(() => now++);
    const doc = { title: TITLE };
    const nav = {
      setAppBadge: vi.fn(() => Promise.resolve()),
      clearAppBadge: vi.fn(() => Promise.resolve()),
    };
    const stop = watchAttention(store, doc, nav);
    expect(doc.title).toBe('Lem');
    store.terminal(about('t1'), 'blocked');
    store.terminal(about('t2'), 'done');
    store.terminal(about('t2'), 'bell');
    expect(attentionCount(store.snapshot())).toBe(2);
    expect(doc.title).toBe('(2) Lem');
    expect(nav.setAppBadge).toHaveBeenLastCalledWith(2);
    store.attended('t1');
    expect(doc.title).toBe('(1) Lem');
    store.attended('t2');
    expect(doc.title).toBe('Lem');
    expect(nav.clearAppBadge).toHaveBeenCalled();
    store.terminal(about('t3'), 'blocked');
    stop();
    expect(doc.title).toBe('Lem');
  });

  it("a number only: no terminal's or machine's name, and a browser without a badge is no error", () => {
    const store = new ActivityStore(() => 1);
    const doc = { title: TITLE };
    watchAttention(store, doc, {});
    store.terminal(about('t1'), 'blocked');
    expect(doc.title).toBe(titleFor(1));
    expect(doc.title).toMatch(/^\(\d+\) Lem$/);
    const refuses = { setAppBadge: () => Promise.reject(new Error('no')) };
    expect(() => watchAttention(store, { title: TITLE }, refuses)).not.toThrow();
  });
});
