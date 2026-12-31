// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cn } from '@lem/design-system/react/cn';
import { menusSettled } from '@lem/design-system/react/menu';
import type { AgentBar } from '@/api/types';
import {
  AGENT_ICON,
  AGENT_VIEW,
  AGENT_WORD,
  VIEW_KEY,
  inView,
  showLayout,
  type AgentHost,
  type AgentShown,
} from './agent-bar';

export function AgentState({ state, words }: { state: AgentShown; words: boolean }) {
  const mark = AGENT_ICON[state];
  return (
    <span
      role="status"
      className={cn(
        mark === undefined ? 'sr-only' : 'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap',
        state === 'waiting' ? 'font-medium text-foreground' : 'text-muted-foreground',
      )}
      title={AGENT_WORD[state] || undefined}
      data-testid="agent-state"
      data-state={state}
    >
      {mark !== undefined && (
        <mark.icon aria-hidden="true" weight="bold" className={cn('size-3.5 shrink-0', mark.className)} />
      )}
      <span className={cn(!(mark?.word === true && words) && 'sr-only')}>{AGENT_WORD[state]}</span>
    </span>
  );
}

// One control with two halves: the raised one is the view on screen, or both are.
export function ViewSwitch({
  host,
  layout,
  phone,
  compact,
  onKeys,
}: {
  host: AgentHost;
  layout: AgentBar['layout'];
  phone: boolean;
  compact: boolean;
  onKeys: () => void;
}) {
  return (
    <span
      role="group"
      aria-label="View"
      className={cn(
        'flex shrink-0 items-center bg-muted',
        phone ? 'mr-2 rounded-lg p-0.5' : compact ? 'mr-1 rounded-[5px] p-px' : 'mr-1.5 rounded-md p-0.5',
      )}
      data-testid="agent-switch"
    >
      {AGENT_VIEW.map(({ view, label, icon: I }) => {
        const lit = inView(layout, view);
        return (
          <button
            key={view}
            type="button"
            aria-label={label}
            aria-pressed={lit}
            aria-keyshortcuts="Control+`"
            title={`${label} (${VIEW_KEY})`}
            className={cn(
              'relative grid cursor-pointer place-items-center before:absolute before:inset-x-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              phone
                ? 'h-8 w-11 rounded-md before:-inset-y-1.5 [&_svg]:size-4'
                : cn(
                    'w-7 [&_svg]:size-3.5',
                    compact ? 'h-[18px] rounded before:-inset-y-[3px]' : 'h-5 rounded before:-inset-y-1.5',
                  ),
              lit ? 'bg-surface text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
            )}
            // The keys stay in the frame that has them, as a press in it would leave them.
            onMouseDown={(e) => e.preventDefault()}
            // The lit one too: it leads back from the terminal shown while the agent asks there.
            // Not the second press of a double click on a menu that lay here: it would give keys.
            onClick={() => {
              if (menusSettled()) showLayout(host, view, onKeys);
            }}
            data-view={view}
          >
            <I aria-hidden="true" />
          </button>
        );
      })}
    </span>
  );
}
