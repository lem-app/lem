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
 * the shell's start page in the click (lib/own-tab.ts). Only where the
 * control plane offers own tabs (me.response own_tab); nowhere else.
 *
 * Also here: lowering program copy for a machine tells its open tabs
 * (POST /v1/tabs/copy, ADR-0014 §9), and the Yours mark.
 */

import { ArrowSquareOutIcon, UserIcon, XIcon } from '@phosphor-icons/react';
import { useEffect, useReducer, useState } from 'react';
import type { ResourceRef } from '@/api/types';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import type { MenuItem } from '@/components/ui/menu';
import { dismissHint, hintDismissed, isWebKit, openOwnTab, tabLabelFor } from '@/lib/own-tab';
import { cn } from '@/lib/utils';
import { pageStorage } from '@/runtime/persist';

export const OWN_TAB = 'Open in its own tab';

/** What the menu item says under its name (ADR-0014 §13; §20 D11). */
export function ownTabDetail(kind: ResourceRef['kind']): string {
  return kind === 'app'
    ? 'Opens without the Workspace. You sign in to the app once more there.'
    : 'Opens without the Workspace.';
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
 * label is known, or where own tabs are off. */
export function useOpenOwnTab(machineId: string, resourceId: string): (() => void) | null {
  const { cfg, session } = useLem();
  const label = useTabLabel(machineId, resourceId);
  if (label === null) return null;
  return () => openOwnTab(pageStorage(), label, session.user.id, cfg);
}

/** The Workspace tab menu's item, or null where own tabs are off. */
export function useOwnTabItem(machineId: string, ref: ResourceRef): MenuItem | null {
  const { session } = useLem();
  const open = useOpenOwnTab(machineId, ref.id);
  if (session.own_tab !== true) return null;
  return {
    label: OWN_TAB,
    icon: <ArrowSquareOutIcon aria-hidden="true" />,
    description: ownTabDetail(ref.kind),
    disabled: open === null,
    onSelect: () => open?.(),
  };
}

/** The resource's Details: the same, as a button. */
export function OwnTabButton({
  machineId,
  resource,
  onOpened,
}: {
  machineId: string;
  resource: ResourceRef;
  onOpened?: () => void;
}) {
  const { session } = useLem();
  const open = useOpenOwnTab(machineId, resource.id);
  if (session.own_tab !== true) return null;
  return (
    <Button
      variant="outline"
      disabled={open === null}
      title={ownTabDetail(resource.kind)}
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

/**
 * Safari's line over an app's pane (ADR-0014 §13), once per app: WebKit
 * keeps a cross-site frame's storage for one session only, so the app's
 * sign-in goes at every restart; at top level it stays. Display only.
 */
export function SafariLine({
  machineId,
  resource,
  label,
  browser,
}: {
  machineId: string;
  resource: ResourceRef;
  /** The app's name, as the tab has it. */
  label: string;
  browser?: string;
}) {
  const { session } = useLem();
  const open = useOpenOwnTab(machineId, resource.id);
  const [dismissed, setDismissed] = useState(() =>
    hintDismissed(pageStorage(), session.user.id, resource.id),
  );
  if (session.own_tab !== true || resource.kind !== 'app' || dismissed || !isWebKit(browser)) return null;
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/70 px-3 py-1 text-xs"
      data-testid="own-tab-safari"
    >
      <p className="min-w-0 flex-1">
        Safari forgets sign-ins inside the Workspace. Open <span className="font-medium">{label}</span> in its
        own tab to stay signed in.
      </p>
      <span className="flex shrink-0 gap-1">
        <Button size="xs" variant="outline" disabled={open === null} onClick={() => open?.()}>
          <ArrowSquareOutIcon aria-hidden="true" />
          {OWN_TAB}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            dismissHint(pageStorage(), session.user.id, resource.id);
            setDismissed(true);
          }}
        >
          <XIcon aria-hidden="true" />
          Dismiss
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

/** Lem's mark of the user's own terminal or app: fixed words. */
export function YoursMarker({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-950',
        className,
      )}
      data-testid="yours-marker"
    >
      <UserIcon className="size-3" aria-hidden="true" />
      Yours
    </span>
  );
}
