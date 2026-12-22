// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useLem } from '@/app-context';
import { useToast } from '@/lib/toasts';
import { openSession, type AgentSession } from '@/runtime/sessions';

/** What a press on a session's row does, wherever the row is: a row that opened nothing says so. */
export function useOpenSession(): (s: AgentSession) => void {
  const { workspace } = useLem();
  const toast = useToast();
  return (s) => {
    openSession(workspace, s).catch(() => {
      toast({ key: 'open-session', text: "Couldn't open the session. Try again.", tone: 'warning' });
    });
  };
}
