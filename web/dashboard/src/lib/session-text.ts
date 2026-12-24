// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A session's own words as the dashboard shows them. An agent on a machine chose them, so they go
// through what a terminal's title does: one line, a length cap, and no character that is unseen,
// turns the text around it, or passes for the dashboard's own marks.

import { since } from '@/lib/utils';
import type { AgentSession, SessionsSnapshot } from '@/runtime/sessions';
import { chromeTitle } from '@/runtime/terminal-signals';

export function sessionTitle(s: Pick<AgentSession, 'title' | 'terminal'>): string {
  return chromeTitle(s.title) || s.terminal.label;
}

// The folder's own name: a whole path is too long for a row, and its end is what tells it apart.
// '' where it would only repeat the title.
export function sessionFolder(s: Pick<AgentSession, 'title' | 'terminal' | 'folder'>): string {
  const name = chromeTitle(s.folder.replace(/\/+$/, '').replace(/^.*\//s, ''));
  return name === sessionTitle(s) ? '' : name;
}

export function sessionAge(ms: number, now: number): string {
  const text = since(ms, now);
  return text === 'just now' ? 'now' : text.replace(/ ago$/, '');
}

const NAMED = 3;

function names(all: readonly string[]): string {
  // "and 1 other" would be no shorter than the name.
  const shown = all.length > NAMED + 1 ? all.slice(0, NAMED) : all.slice(0, -1);
  const last = all.length > NAMED + 1 ? `${all.length - NAMED} others` : (all[all.length - 1] ?? '');
  return shown.length === 0 ? last : `${shown.join(', ')} and ${last}`;
}

type Say = (who: string, many: boolean) => string;

const UNAVAILABLE: Record<'refused' | 'failed' | 'locked' | 'limit', Say> = {
  refused: (who, many) => `${who} ${many ? 'do' : 'does'} not list sessions.`,
  failed: (who) => `Could not connect to ${who}.`,
  locked: (who, many) =>
    `${who} ${many ? 'are' : 'is'} locked. Use your passkey to see ${many ? 'their' : 'its'} sessions.`,
  limit: (who) => `Too many machines at once to list ${who}.`,
};

// Why a machine's sessions are not in the list, or not all of them: one line a reason, so many
// machines switched off are still one line.
export function sessionNotes(machines: SessionsSnapshot['machines']): string[] {
  const by = new Map<string, { names: string[]; say: Say }>();
  const add = (reason: string, name: string, say: Say) => {
    const had = by.get(reason);
    if (had === undefined) by.set(reason, { names: [name], say });
    else had.names.push(name);
  };
  for (const { machine, is } of machines) {
    const name = machine.alias;
    switch (is.state) {
      case 'listed':
        if (is.more)
          add('more', name, (who, many) => `${who} ${many ? 'have' : 'has'} more sessions than are shown.`);
        if (is.why !== undefined) add(is.why, name, UNAVAILABLE[is.why]);
        break;
      case 'asking':
        add('asking', name, (who) => `Connecting to ${who}…`);
        break;
      case 'offline':
        add('offline', name, (who, many) => `${who} ${many ? 'are' : 'is'} offline.`);
        break;
      case 'old':
        add(
          `old ${is.needs}`,
          name,
          (who, many) =>
            `${who} ${many ? 'need' : 'needs'} Lem Engine ${is.needs} or newer to list sessions.`,
        );
        break;
      case 'unavailable':
        add(is.why, name, UNAVAILABLE[is.why]);
        break;
    }
  }
  return [...by.values()].map((r) => r.say(names(r.names), r.names.length > 1));
}
