// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the pane's bar shows of the coding agent in its terminal. A frame names a state and a layout
// from a fixed set (runtime/frame-host.ts); every word and icon for them is the dashboard's, here.

import {
  CheckCircleIcon,
  CircleDashedIcon,
  CircleNotchIcon,
  HandIcon,
  WifiSlashIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useSyncExternalStore } from 'react';
import type { AgentBar, AgentLayout } from '@/api/types';
import type { ProgramState } from '@/runtime/terminal-signals';
import type { Tab } from '@/runtime/workspace';

// Two of the dashboard's own beside the frame's: a turn that ended while this page watched, and an
// agent that waits for the owner of a terminal shared with the user.
export type AgentShown = AgentBar['state'] | 'done' | 'owner';

export function agentShown(
  state: AgentBar['state'],
  signal: ProgramState | null,
  guest: boolean,
): AgentShown {
  if (state === 'idle' && signal === 'done') return 'done';
  if (state === 'waiting' && guest) return 'owner';
  return state;
}

export const AGENT_WORD: Record<AgentShown, string> = {
  none: '',
  idle: 'Ready',
  done: 'Done',
  owner: 'Waiting',
  busy: 'Working',
  waiting: 'Needs you',
  ended: 'Ended',
  reconnecting: 'Reconnecting',
};

export const AGENT_ICON: Record<AgentShown, { icon: Icon; className: string } | null> = {
  none: null,
  idle: { icon: CircleDashedIcon, className: 'text-muted-foreground' },
  done: { icon: CheckCircleIcon, className: 'text-emerald-600' },
  owner: { icon: CircleDashedIcon, className: 'text-muted-foreground' },
  busy: { icon: CircleNotchIcon, className: 'text-sky-600 motion-safe:animate-spin' },
  waiting: { icon: HandIcon, className: 'text-amber-600' },
  ended: { icon: CheckCircleIcon, className: 'text-muted-foreground' },
  reconnecting: { icon: WifiSlashIcon, className: 'text-muted-foreground' },
};

export const AGENT_LAYOUT: [AgentLayout, string][] = [
  ['agent', 'Agent'],
  ['terminal', 'Terminal'],
  ['both', 'Both'],
];

// The least width of a frame that shows the conversation beside the terminal. Must match VIEW.both
// in internal/control/web/agent-view.js.
export const AGENT_BOTH_MIN = 720;

// Whether a bar this wide has room for every layout's name and the state's word.
export const showsAll = (width: number): boolean => width >= 460;

const unwatched = () => () => {};

// What the terminal's frame says of its coding agent; null where it says there is none.
export function useAgentBar(tab: Tab | null): AgentBar | null {
  const host = tab?.ref.kind === 'terminal' ? tab.host : null;
  return useSyncExternalStore(host?.onAgent ?? unwatched, () => host?.agent() ?? null);
}
