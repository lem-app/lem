// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The key that changes between an agent's conversation and its terminal, pressed while the dashboard
// has the keys. In a frame it is the frame's own (term.js): the dashboard never sees it there.

import { useEffect, useRef } from 'react';
import { menusSettled } from '@lem/design-system/react/menu';
import { typable } from '@/runtime/focus-guard';
import type { Tab } from '@/runtime/workspace';
import { isViewKey, otherView, showLayout } from '../agent-bar';
import { dialogOpen } from './pane-mode';

export function useViewKey(env: {
  visible: boolean;
  tab: Tab | null;
  giveKeys: (key: string) => void;
}): void {
  const latest = useRef(env);
  latest.current = env;
  // After pane mode's listener, which takes every key while it is on.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isViewKey(e)) return;
      const { visible, tab, giveKeys } = latest.current;
      const host = tab?.ref.kind === 'terminal' ? tab.host : null;
      const bar = host?.agent() ?? null;
      if (!visible || tab === null || host === null || bar === null) return;
      // A dialog's, a menu's or a field's own.
      if (dialogOpen() || !menusSettled()) return;
      if (document.activeElement instanceof HTMLElement && typable(document.activeElement)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) showLayout(host, otherView(bar.layout), () => giveKeys(tab.id));
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}
