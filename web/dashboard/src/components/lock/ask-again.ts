// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useRef } from 'react';
import { useLem } from '@/app-context';
import { useInventory } from '@/lib/inventory';

// Asks the machines when the page comes to the front, and every so many milliseconds while it is there:
// the person runs lem lock off elsewhere, and nothing tells this page.
export function useAskAgain(on: boolean, every?: number): void {
  const { lock } = useLem();
  const { active } = useInventory();
  // The list is made anew with every answer about a machine's resources: only other machines are news.
  const listed = useRef(active);
  useEffect(() => void (listed.current = active), [active]);
  const ids = active.map((m) => m.machine_id).join(' ');
  useEffect(() => {
    if (!on || ids === '') return;
    let asking = false;
    const ask = () => {
      if (asking || document.visibilityState !== 'visible') return;
      asking = true;
      const done = () => void (asking = false);
      lock.look(listed.current).then(done, done);
    };
    ask();
    const timer = every === undefined ? undefined : window.setInterval(ask, every);
    window.addEventListener('focus', ask);
    document.addEventListener('visibilitychange', ask);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', ask);
      document.removeEventListener('visibilitychange', ask);
    };
  }, [lock, ids, on, every]);
}
