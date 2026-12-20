// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Tells a terminal's frame whether someone other than this user may type in it, so that its Agent
// view says "You" only where that is true. One boolean: no name, id or count goes to the frame.

import { useEffect } from 'react';
import type { ShareItem } from '@/api/types';
import type { Loaded } from '@/app-context';
import { useSharing } from '@/lib/share-store';
import type { Tab } from '@/runtime/workspace';

// A share that may type and is not over: its guest may type now, or once they accept.
const LIVE = new Set<ShareItem['state']>(['invited', 'accepted', 'active']);

// A guest is someone else to the owner, and the owner to a guest. The owner's list not loaded yet
// counts as none: the frame is told again when it comes.
export function othersType(
  guest: boolean,
  owned: Loaded<ShareItem[]>,
  machineId: string,
  terminalId: string,
): boolean {
  if (guest) return true;
  if (owned.state !== 'ok') return false;
  return owned.value.some(
    (s) =>
      s.machine_id === machineId &&
      s.resource === terminalId &&
      s.role === 'terminal.typist' &&
      LIVE.has(s.state),
  );
}

export function AgentOthers({ tab }: { tab: Tab }) {
  const { owned } = useSharing();
  const on = othersType(tab.guest !== undefined, owned, tab.machineId, tab.ref.id);
  const host = tab.host;
  useEffect(() => {
    host?.agentOthers(on);
  }, [host, on]);
  return null;
}
