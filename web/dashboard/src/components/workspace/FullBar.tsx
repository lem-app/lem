// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ArrowsInSimpleIcon, DotsThreeIcon } from '@phosphor-icons/react';
import { Button } from '@lem/design-system/react/button';
import { MenuButton } from '@lem/design-system/react/menu';
import { FullPresence, GuestBar } from '@/components/sharing/Presence';
import type { Tab } from '@/runtime/workspace';
import { shownState, showLayout, useAgentBar, useRoomForBoth } from './agent-bar';
import { AgentState, ViewSwitch } from './AgentControls';
import { fine, useConn } from './conn';
import { useShownSignals } from './TabSignals';

export function FullBar({ tab, onExit, onKeys }: { tab: Tab; onExit: () => void; onKeys: () => void }) {
  const { host } = tab;
  const agent = useAgentBar(host);
  const room = useRoomForBoth();
  const conn = useConn(tab);
  const sig = useShownSignals(tab, conn);
  const state = agent !== null && fine(conn) && (
    <AgentState state={shownState(agent.state, sig.state, tab.guest !== undefined)} words />
  );
  const views = agent !== null && host !== null && (
    <ViewSwitch host={host} layout={agent.layout} phone={false} compact={false} onKeys={onKeys} />
  );
  // Kept while both are shown, or the control beside it would move under the pointer.
  const more = agent !== null && host !== null && room && (
    <MenuButton
      size="icon-sm"
      variant="ghost"
      aria-label="More"
      menuLabel="More"
      items={[
        {
          label: 'Show both',
          disabled: agent.layout === 'both',
          onSelect: () => showLayout(host, 'both', onKeys),
        },
      ]}
      data-testid="full-more"
    >
      <DotsThreeIcon aria-hidden="true" />
    </MenuButton>
  );
  const exit = (
    <Button
      size="icon-sm"
      variant="outline"
      className="pointer-events-auto opacity-60 shadow-sm hover:opacity-100 focus-visible:opacity-100"
      aria-label={`Exit full screen: ${tab.label} on ${tab.machineAlias}`}
      title="Exit full screen"
      onClick={onExit}
      data-testid="exit-full"
    >
      <ArrowsInSimpleIcon aria-hidden="true" />
    </Button>
  );
  // Someone else's terminal or app keeps Lem's mark and its owner's name in
  // full screen, above the frame: nothing the frame draws is under them.
  if (tab.guest !== undefined)
    return (
      <GuestBar tab={tab}>
        {state}
        {views}
        {more}
        {exit}
      </GuestBar>
    );
  if (agent !== null)
    return (
      <div
        className="flex shrink-0 items-center gap-1.5 border-b border-border bg-surface px-2 py-1 text-xs text-foreground"
        data-testid="full-bar"
      >
        <span className="min-w-0 truncate font-semibold">{tab.label}</span>
        <span className="min-w-0 truncate text-muted-foreground">{tab.machineAlias}</span>
        {state}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {views}
          <FullPresence tab={tab} />
          {more}
          {exit}
        </span>
      </div>
    );
  return (
    <div className="pointer-events-none absolute top-[calc(env(safe-area-inset-top)+0.375rem)] right-[calc(env(safe-area-inset-right)+0.375rem)] z-20 flex items-start gap-1.5 [&>*]:pointer-events-auto">
      <FullPresence tab={tab} />
      {exit}
    </div>
  );
}
