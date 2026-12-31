// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What the pane's bar shows of the coding agent in its terminal. A frame names a state and a layout
// from a fixed set (runtime/frame-host.ts); every word and icon for them is the dashboard's, here.

import {
  ChatTextIcon,
  CircleDashedIcon,
  CircleNotchIcon,
  HandIcon,
  TerminalIcon,
  WifiSlashIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useSyncExternalStore } from 'react';
import { coarseNow } from '@lem/design-system/react/viewport';
import type { AgentBar, AgentLayout } from '@/api/types';
import type { KeyLike } from '@/runtime/pane-mode';
import type { ProgramState } from '@/runtime/terminal-signals';
import { backdropOf, currentLook, onLookChange } from '@/runtime/term-look';
import type { Tab } from '@/runtime/workspace';

// Two of the dashboard's own beside the frame's: a turn that ended while this page watched, and an
// agent that waits for the owner of a terminal shared with the user.
export type AgentShown = AgentBar['state'] | 'done' | 'owner';

export function shownState(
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

// Only a state that says something is drawn: at work, waiting for someone, cut off. The others are
// words for a screen reader.
export const AGENT_ICON: Partial<Record<AgentShown, { icon: Icon; className: string; word: boolean }>> = {
  owner: { icon: CircleDashedIcon, className: 'text-muted-foreground', word: true },
  busy: { icon: CircleNotchIcon, className: 'text-sky-600 motion-safe:animate-spin', word: false },
  waiting: { icon: HandIcon, className: 'text-amber-600', word: true },
  reconnecting: { icon: WifiSlashIcon, className: 'text-muted-foreground', word: true },
};

// The least width of a frame that shows the conversation beside the terminal. Must match VIEW.both
// in internal/control/web/agent-view.js.
export const AGENT_BOTH_MIN = 720;

const onResize = (fn: () => void) => {
  window.addEventListener('resize', fn);
  return () => window.removeEventListener('resize', fn);
};

/** Whether a frame as wide as the window has the room for both views. */
export const useRoomForBoth = (): boolean =>
  useSyncExternalStore(onResize, () => window.innerWidth >= AGENT_BOTH_MIN);

export type AgentView = 'agent' | 'terminal';

export const AGENT_VIEW: { view: AgentView; label: string; icon: Icon }[] = [
  { view: 'agent', label: 'Agent', icon: ChatTextIcon },
  { view: 'terminal', label: 'Terminal', icon: TerminalIcon },
];

export const inView = (layout: AgentBar['layout'], view: AgentView): boolean =>
  layout === 'both' || view === (layout === 'asking' ? 'agent' : layout);

export type AgentHost = NonNullable<Tab['host']>;

/** Asks the frame for a layout, and gives it the keys as a press in it would. */
export function showLayout(host: AgentHost, layout: AgentLayout, giveKeys: () => void): void {
  host.agentLayout(layout);
  // On a touch screen they would raise the keyboard, which only a press in the frame may.
  if (!coarseNow()) giveKeys();
}

/** The view the key changes to. From both, the terminal: the key is known for it elsewhere. */
export const otherView = (layout: AgentBar['layout']): AgentView =>
  layout === 'terminal' ? 'agent' : 'terminal';

export const VIEW_KEY = 'Ctrl+`';

// By the character, not the place on the keyboard: elsewhere that place has a character of its own,
// whose Ctrl a terminal's programs use. Must match term.js viewKey.
export function isViewKey(e: KeyLike & { type: string; isTrusted: boolean }): boolean {
  if (e.type !== 'keydown' || !e.isTrusted || e.isComposing === true) return false;
  return e.key === '`' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
}

const unwatched = () => () => {};

// What the terminal's frame says of its coding agent; null where it says there is none.
export function useAgentBar(host: AgentHost | null): AgentBar | null {
  return useSyncExternalStore(host?.onAgent ?? unwatched, () => host?.agent() ?? null);
}

/** The colour behind a terminal's frame, before it is there too; undefined for an app's. */
export function useBackdrop(tab: Tab | null): string | undefined {
  return useBackdropOf(tab?.host ?? null, tab?.ref.kind);
}

export function useBackdropOf(
  host: AgentHost | null,
  kind: Tab['ref']['kind'] | undefined,
): string | undefined {
  const layout = useAgentBar(host)?.layout;
  const colour = useSyncExternalStore(onLookChange, () => backdropOf(currentLook(), layout));
  return kind === 'terminal' ? colour : undefined;
}
