// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ArrowSquareOutIcon, XIcon } from '@phosphor-icons/react';
import { useEffect, useReducer, useState, useSyncExternalStore } from 'react';
import { Button } from '@lem/design-system/react/button';
import type { ResourceRef } from '@/api/types';
import { useLem } from '@/app-context';
import { dismissHint, hintDismissed, isWebKit, openOwnTab, tabLabelFor } from '@/lib/own-tab';
import { pageStorage } from '@/runtime/persist';

export const OWN_TAB = 'Open in its own tab';

export function ownTabCost(kind: ResourceRef['kind']): string | null {
  return kind === 'app' ? 'You sign in to the app once more there.' : null;
}

// Keyed by the CP origin, the user, the machine and the resource: a sign-in as another user in the
// same page load never reuses the previous user's label.
const labels = new Map<string, string>();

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

export function useOpenOwnTab(
  machineId: string,
  resourceId: string,
  moved?: () => void,
): (() => void) | null {
  const { cfg, session, lock, workspace } = useLem();
  const label = useTabLabel(machineId, resourceId);
  if (label === null) return null;
  return () => {
    // Somebody else's machine is not in this browser's lock: its tab gets nothing of it.
    const guest = workspace.snapshot.tabs.some(
      (t) => t.machineId === machineId && t.ref.id === resourceId && t.guest !== undefined,
    );
    // A lock that has ended counts too: only a tab that sent a key can be told so.
    const holds = lock.view.kept !== 'none' && !guest;
    openOwnTab(pageStorage(), label, session.user.id, cfg, Date.now(), moved, holds);
  };
}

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

export const SAFARI_LINE = 'Safari signs you out of apps in the Workspace.';

// WebKit keeps a cross-site frame's storage for one session only, so the app's sign-in goes at
// every restart; at top level it stays.
export function SafariLine({
  machineId,
  resource,
  browser,
  moved,
}: {
  machineId: string;
  resource: ResourceRef;
  browser?: string;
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

// Every Ask first and Off is sent, even one that seems no lower: this page cannot always know a
// tab's mode, and the CP never raises it. Allowed is never sent: the contract takes no allow.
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
