// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Tells a terminal's frame whether someone other than this user may type in it, so that its Agent
// view marks the messages it did not send only where that is true. One boolean: no name, id or
// count goes to the frame.

import { useEffect } from 'react';
import type { ShareItem } from '@/api/types';
import type { Loaded } from '@/app-context';
import { anyFact, marksOthers, typistFact, type TypistFact } from '@/lib/agent-others';
import { useSharing } from '@/lib/share-store';
import type { Tab } from '@/runtime/workspace';

// A share that may type and is not over: its guest may type now, or once they accept.
const LIVE = new Set<ShareItem['state']>(['invited', 'accepted', 'active']);

// What the owner's share list says of one terminal. Not loaded yet: none, and the frame is told
// again when it comes. Not read, or its latest poll failed: not known.
export function ownedFact(
  owned: Loaded<ShareItem[]>,
  failed: boolean,
  machineId: string,
  terminalId: string,
): TypistFact {
  if (owned.state === 'loading') return 'none';
  if (owned.state !== 'ok' || failed) return 'unknown';
  return anyFact(
    owned.value
      .filter((s) => s.machine_id === machineId && s.resource === terminalId)
      .map((s) => typistFact(s.typist_connected, s.role === 'terminal.typist' && LIVE.has(s.state))),
  );
}

export function othersType(
  guest: boolean,
  owned: Loaded<ShareItem[]>,
  machineId: string,
  terminalId: string,
  failed = false,
): boolean {
  return marksOthers(guest, ownedFact(owned, failed, machineId, terminalId));
}

export function AgentOthers({ tab }: { tab: Tab }) {
  const { owned, ownedFailed } = useSharing();
  const on = othersType(tab.guest !== undefined, owned, tab.machineId, tab.ref.id, ownedFailed);
  const host = tab.host;
  useEffect(() => {
    host?.agentOthers(on);
  }, [host, on]);
  return null;
}
