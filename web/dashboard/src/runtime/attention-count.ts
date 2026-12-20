// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// How many terminals call for the user, where the browser shows it without the page: the tab's
// title, and the icon's badge where Lem is installed. A number only: no terminal's name, nothing
// a program or an agent said.

import type { ActivitySnapshot, ActivityStore } from './activity';

export const TITLE = 'Lem';

// Terminals that wait on the user, and those that finished or rang unseen.
export function attentionCount(snap: ActivitySnapshot): number {
  const tabs = new Set<string>();
  for (const i of snap.needsYou) if (i.target.kind === 'tab') tabs.add(i.target.tabId);
  for (const i of snap.recent) if (i.unseen && i.target.kind === 'tab') tabs.add(i.target.tabId);
  return tabs.size;
}

export function titleFor(count: number): string {
  return count > 0 ? `(${count}) ${TITLE}` : TITLE;
}

interface Badge {
  setAppBadge?: (n?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
}

export function watchAttention(
  store: ActivityStore,
  doc: { title: string } = document,
  nav: Badge = navigator as Badge,
): () => void {
  let shown = -1;
  const badge = (n: number) => {
    try {
      // Refused outside an installed app, or where the user has not allowed it: the title says it.
      void (n > 0 ? nav.setAppBadge?.(n) : nav.clearAppBadge?.())?.catch(() => {});
    } catch {
      // The same.
    }
  };
  const tell = () => {
    const n = attentionCount(store.snapshot());
    if (n === shown) return;
    shown = n;
    doc.title = titleFor(n);
    badge(n);
  };
  tell();
  const stop = store.subscribe(tell);
  return () => {
    stop();
    doc.title = TITLE;
    badge(0);
  };
}
