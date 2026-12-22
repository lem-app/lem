// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useState } from 'react';
import type { AgentSession } from '@/runtime/sessions';

// While hold is true a row stays where it is, whatever becomes of its session, so that a press
// lands on the row it was aimed at. A session that comes meanwhile goes last.
export function useSteadyOrder(sessions: readonly AgentSession[], hold: boolean): readonly AgentSession[] {
  const [kept, setKept] = useState(sessions);
  if (!hold) {
    if (kept !== sessions) setKept(sessions);
    return sessions;
  }
  const at = new Map(kept.map((s, i) => [s.key, i]));
  const place = (s: AgentSession) => at.get(s.key) ?? kept.length;
  return [...sessions].sort((a, b) => place(a) - place(b));
}

// Only idle sessions are ever left out, and never one alone: the line that says so takes its room.
export function firstRows(sessions: readonly AgentSession[], most: number): readonly AgentSession[] {
  let n = most;
  sessions.forEach((s, i) => {
    if (s.state !== 'idle' && i >= n) n = i + 1;
  });
  return sessions.length <= n + 1 ? sessions : sessions.slice(0, n);
}
