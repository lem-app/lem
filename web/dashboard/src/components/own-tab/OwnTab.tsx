// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

/**
 * "Open in its own tab" in the dashboard's chrome (ADR-0014 §13): the
 * Workspace tab's menu (the owner's and a guest's), the resource's Details,
 * and Safari's line over an app's pane. Each writes the intent and opens
 * the shell's start page in the click (lib/own-tab.ts). Where the resource
 * has a pane, the pane keeps its place and lets go of its connection once
 * the tab's code is minted (watchMoved, Workspace.elsewhere), until Use
 * here. Only where the control plane offers own tabs
 * (me.response own_tab); nowhere else.
 *
 * Also here: lowering program copy for a machine tells its open tabs
 * (POST /v1/tabs/copy, ADR-0014 §9), and the Yours mark.
 */

import { ArrowSquareOutIcon, XIcon } from '@phosphor-icons/react';
import { useEffect, useReducer, useState, useSyncExternalStore } from 'react';
import type { ResourceRef } from '@/api/types';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import type { MenuItem } from '@/components/ui/menu';
import { dismissHint, hintDismissed, isWebKit, openOwnTab, tabLabelFor } from '@/lib/own-tab';
import { pageStorage } from '@/runtime/persist';

export const OWN_TAB = 'Open in its own tab';

/** What opening an app in its own tab costs, where it can still be
 * declined (the confirm page, Details): null for a terminal. The menu item
 * is its label only. */
export function ownTabCost(kind: ResourceRef['kind']): string | null {
  return kind === 'app' ? 'You sign in to the app once more there.' : null;
}

/** Computed t labels, so a click can open its window at once. Keyed by
 * the control plane's origin, the user, the machine and the resource: a
 * sign-in as another user in the same page load computes its own label,
 * never one of the user before. */
const labels = new Map<string, string>();

/** The resource's t label for the signed-in user, once computed (async,
 * first render null); null where own tabs are off. */
export function useTabLabel(machineId: string, resourceId: string): string | null {
  const { cfg, session } = useLem();
  const on = session.own_tab === true;
  const key = `${cfg.cpOrigin}\n${session.user.id}\n${machineId}\n${resourceId}`;
  const [, computed] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!on || labels.has(key)) return;
    let live = true;
    tabLabelFor({ cpOrigin: cfg.cpOrigin, userId: session.user.id, machineId, resourceId }).then(
      (l) => {
        labels.set(key, l);
        if (live) computed();
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [on, key, cfg.cpOrigin, session.user.id, machineId, resourceId]);
  return on ? (labels.get(key) ?? null) : null;
}

/** Opens the resource in its own tab now, in the click; false until its
 * label is known, or where own tabs are off. From a pane, moved lets the
 * pane go once the tab is opened (Workspace.elsewhere), and never when it
 * is not. */
export function useOpenOwnTab(
  machineId: string,
  resourceId: string,
  moved?: () => void,
): (() => void) | null {
  const { cfg, session } = useLem();
  const label = useTabLabel(machineId, resourceId);
  if (label === null) return null;
  return () => openOwnTab(pageStorage(), label, session.user.id, cfg, Date.now(), moved);
}

/** The Workspace tab menu's item, or null where own tabs are off: moved
 * lets the pane go once its tab is opened. */
export function useOwnTabItem(machineId: string, ref: ResourceRef, moved?: () => void): MenuItem | null {
  const { session } = useLem();
  const open = useOpenOwnTab(machineId, ref.id, moved);
  if (session.own_tab !== true) return null;
  return {
    label: OWN_TAB,
    icon: <ArrowSquareOutIcon aria-hidden="true" />,
    disabled: open === null,
    onSelect: () => open?.(),
  };
}

/** The resource's Details: the same, as a button. As the pane menu's,
 * while the resource has a pane in this page's Workspace: once the tab's
 * code is minted its panes keep their place and let go of their
 * connections (Workspace.elsewhere); with none there is nothing to let go,
 * and no mark is asked for. */
export function OwnTabButton({
  machineId,
  resource,
  onOpened,
}: {
  machineId: string;
  resource: ResourceRef;
  onOpened?: () => void;
}) {
  const { session, workspace } = useLem();
  const tabs = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
  const panes = tabs
    .filter((t) => t.machineId === machineId && t.ref.id === resource.id && t.elsewhere !== true)
    .map((t) => t.id);
  const moved = panes.length === 0 ? undefined : () => panes.forEach((id) => workspace.elsewhere(id));
  const open = useOpenOwnTab(machineId, resource.id, moved);
  if (session.own_tab !== true) return null;
  return (
    <Button
      variant="outline"
      disabled={open === null}
      title={ownTabCost(resource.kind) ?? undefined}
      onClick={() => {
        open?.();
        onOpened?.();
      }}
    >
      <ArrowSquareOutIcon aria-hidden="true" />
      {OWN_TAB}
    </Button>
  );
}

/** Safari's line, in its words (ADR-0014 §13). */
export const SAFARI_LINE = 'Safari signs you out of apps in the Workspace.';

/**
 * Safari's line over an app's pane (ADR-0014 §13), once per app: WebKit
 * keeps a cross-site frame's storage for one session only, so the app's
 * sign-in goes at every restart; at top level it stays. Display only.
 * The sentence keeps its own width and the buttons wrap under it where the
 * pane is too narrow for one row (a phone), never squeezing it.
 */
export function SafariLine({
  machineId,
  resource,
  browser,
  moved,
}: {
  machineId: string;
  resource: ResourceRef;
  browser?: string;
  /** Lets the pane go once the tab is opened, as the menu item does. */
  moved?: () => void;
}) {
  const { session } = useLem();
  const open = useOpenOwnTab(machineId, resource.id, moved);
  const [dismissed, setDismissed] = useState(() =>
    hintDismissed(pageStorage(), session.user.id, resource.id),
  );
  if (session.own_tab !== true || resource.kind !== 'app' || dismissed || !isWebKit(browser)) return null;
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/70 px-3 py-1 text-xs"
      data-testid="own-tab-safari"
    >
      <p className="min-w-0 grow">{SAFARI_LINE}</p>
      <span className="flex shrink-0 items-center gap-1">
        <Button size="xs" variant="outline" disabled={open === null} onClick={() => open?.()}>
          <ArrowSquareOutIcon aria-hidden="true" />
          {OWN_TAB}
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          className="size-7"
          aria-label="Dismiss"
          onClick={() => {
            dismissHint(pageStorage(), session.user.id, resource.id);
            setDismissed(true);
          }}
        >
          <XIcon aria-hidden="true" />
        </Button>
      </span>
    </div>
  );
}

/**
 * Setting a machine's program copy to Ask first or Off in this page sets it
 * in this session's open tabs of that machine too (ADR-0014 §9, §20 D6).
 * Every Ask first and Off is sent, even one that seems no lower: this page
 * cannot always know the mode a tab was opened with (another page, storage
 * refused), and the control plane never raises a tab's mode. Allowed is
 * never sent: a raise reaches only tabs opened after it, and the contract
 * takes no allow.
 */
export function OwnTabCopySync() {
  const { workspace, api, session } = useLem();
  const on = session.own_tab === true;
  useEffect(() => {
    if (!on) return;
    return workspace.copy.onSet((machineId, mode) => {
      if (mode === 'allow') return;
      void api.lowerTabCopy(machineId, mode).catch(() => {});
    });
  }, [on, workspace, api]);
  return null;
}
