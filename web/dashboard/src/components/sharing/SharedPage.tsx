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
 * Shared with me (/shared; docs/design/sharing.md §3.6): what other people
 * share with this user, apart from their own terminals: invitations
 * addressed to them, those waiting for the owner, the terminals they can
 * open, and what ended in the last 14 days. A shared terminal opens in a
 * workspace tab through the share (a guest connection); nothing else of
 * the owner's machine is shown anywhere.
 *
 * ?open=<share> (the return path of the sign-in a "Can type" terminal
 * needs) opens that share's terminal once the list says it is active.
 */

import {
  AppWindowIcon,
  ArrowSquareOutIcon,
  CircleNotchIcon,
  DotsThreeIcon,
  FlagIcon,
  SignOutIcon,
  TerminalWindowIcon,
  UsersThreeIcon,
} from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import type { ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { PageHeader } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { useLive } from '@/components/dialogs/use-live';
import { Button } from '@/components/ui/button';
import { Alert, Card, Skeleton } from '@/components/ui/card';
import { MenuButton, type MenuItem } from '@/components/ui/menu';
import { navigate } from '@/lib/router';
import { cn } from '@/lib/utils';
import { usePoll, useSharing, useSharingStore } from '@/lib/share-store';
import {
  endText,
  failText,
  heldGuestText,
  isAppShare,
  isHeld,
  isOver,
  isShareId,
  ownerName,
  ownersMachine,
  plain,
  stateText,
  tabStorage,
  takePendingOpen,
  resourceName,
} from '@/lib/sharing';
import type { Workspaces } from '@/runtime/workspace';
import { tidyEndedAppShares } from '@/session/guest-origins';
import { clearOriginInFrame } from '@/session/signout';
import { originCore } from '@lem/runtime/lem-label.js';
import { Group, RoleBadge, Text } from './bits';

/** Whether this browser can open the share's terminal or app now: any
 * active share ("Can view", "Can type", "Can use"); an app's only while its
 * port is known (the frame's init needs it: absent once the app is gone
 * from its machine). A held app opens too: the tab says it is paused. */
export function canOpenShared(s: ShareItem): boolean {
  return s.state === 'active' && (!isAppShare(s) || s.upstream !== undefined);
}

/** Opens an active share's terminal or app in the workspace, and goes there. */
export async function openShared(workspace: Pick<Workspaces, 'openShared'>, s: ShareItem): Promise<void> {
  navigate('/workspace');
  await workspace.openShared(s, { label: resourceName(s), machine: ownersMachine(s), owner: ownerName(s) });
}

/**
 * ADR-0013 §7.1: an app shared with the user that ended leaves nothing of
 * its origin behind, once no tab frames it (session/guest-origins.ts). Runs
 * whenever Shared with me is read again; renders nothing.
 */
export function GuestOriginTidy() {
  const { api, cfg, session } = useLem();
  const { shared, apps } = useSharing();
  const running = useRef(false);
  useEffect(() => {
    if (!apps || shared.state !== 'ok' || running.current || typeof localStorage === 'undefined') return;
    if (!shared.value.some((s) => isAppShare(s) && isOver(s))) return;
    running.current = true;
    void tidyEndedAppShares(
      {
        storage: localStorage,
        cpOrigin: cfg.cpOrigin,
        userId: session.user.id,
        core: originCore,
        // The list as the control plane has it now, not this tab's last poll.
        reread: () =>
          api.shared().then(
            (r) => r.shares,
            () => null,
          ),
        clearOrigin: (e) => clearOriginInFrame(e, cfg.originSuffix, cfg.originPort),
      },
      shared.value,
    )
      .catch(() => {})
      .finally(() => {
        running.current = false;
      });
  }, [apps, shared, api, cfg, session.user.id]);
  return null;
}

function GranteeRow({ share, shown = false }: { share: ShareItem; shown?: boolean }) {
  const { api, workspace } = useLem();
  // Linked to (?open= without this tab's marker): shown, and its Open
  // focused, for the user to click.
  const row = useRef<HTMLLIElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!shown) return;
    row.current?.scrollIntoView?.({ block: 'center' });
    openButton.current?.focus();
  }, [shown]);
  const dialogs = useDialogs();
  const store = useSharingStore();
  const live = useLive();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const why = endText(share, 'grantee');

  const leave = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.leaveShare(share.id);
      await store?.refresh('shared');
    } catch (e) {
      if (live.current) setError(failText(e));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const items: MenuItem[] = [];
  if (share.state === 'active' || share.state === 'accepted')
    items.push({
      label: share.state === 'active' ? 'Leave' : 'Withdraw',
      icon: <SignOutIcon aria-hidden="true" />,
      onSelect: () => void leave(),
    });
  items.push({
    label: 'Report…',
    icon: <FlagIcon aria-hidden="true" />,
    onSelect: () => dialogs.open({ kind: 'report', share, side: 'grantee' }),
  });

  return (
    <li
      ref={row}
      className={cn(
        'flex items-center gap-3 py-3',
        shown && '-mx-2 rounded-lg px-2 ring-2 ring-ring ring-offset-2 ring-offset-background',
      )}
      data-testid={`shared-${share.id}`}
      data-highlighted={shown ? 'true' : undefined}
    >
      <span
        aria-hidden="true"
        className="hidden size-9 shrink-0 place-items-center rounded-lg border border-border bg-subtle text-muted-foreground sm:grid"
      >
        {isAppShare(share) ? <AppWindowIcon className="size-4" /> : <TerminalWindowIcon className="size-4" />}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm">
          <Text value={resourceName(share)} className="font-medium" />
          <Text value={ownersMachine(share)} className="text-muted-foreground" />
        </p>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <RoleBadge role={share.role} />
          <span>{stateText(share, 'grantee')}</span>
          {share.owner_email !== undefined && share.state === 'invited' && (
            <Text value={share.owner_email} className="max-w-56" />
          )}
        </p>
        {why !== null && <p className="text-xs text-muted-foreground">{why}</p>}
        {isHeld(share) && (
          <p className="text-xs font-medium text-amber-800" data-testid="shared-held">
            {heldGuestText(share)}
          </p>
        )}
        {share.state === 'active' && !canOpenShared(share) && (
          <p className="text-xs text-muted-foreground">This app isn&apos;t on its machine right now.</p>
        )}
        {error !== null && (
          <p role="alert" className="text-xs text-red-700">
            {error}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {share.state === 'invited' && (
          <Button
            size="sm"
            className="max-md:h-11"
            onClick={() => dialogs.open({ kind: 'invitation', share })}
          >
            Review
          </Button>
        )}
        {share.state === 'active' && (
          <Button
            size="sm"
            className="max-md:h-11"
            ref={openButton}
            disabled={!canOpenShared(share)}
            aria-label={`Open ${plain(resourceName(share))}`}
            onClick={() => {
              void openShared(workspace, share).catch((e: unknown) => {
                if (live.current && !(e instanceof DOMException)) setError(failText(e));
              });
            }}
          >
            <ArrowSquareOutIcon aria-hidden="true" />
            Open
          </Button>
        )}
        <MenuButton
          size="icon-sm"
          variant="ghost"
          className="max-md:size-11"
          aria-label={`More: ${plain(resourceName(share))}`}
          title="More"
          menuLabel={`More: ${plain(resourceName(share))}`}
          disabled={busy}
          items={items}
        >
          {busy ? (
            <CircleNotchIcon className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
          ) : (
            <DotsThreeIcon aria-hidden="true" />
          )}
        </MenuButton>
      </div>
    </li>
  );
}

export function SharedPage() {
  const { workspace } = useLem();
  const { state, apps, shared, sharedMore } = useSharing();
  const store = useSharingStore();
  usePoll('shared');
  // Looking at the page counts as seeing what was given (the nav's count),
  // on arrival and on leaving, so what came while it was open counts too.
  useEffect(() => {
    store?.markSeen();
    return () => store?.markSeen();
  }, [store]);
  useEffect(() => {
    if (shared.state === 'ok') store?.markSeen();
  }, [shared, store]);
  const opened = useRef(false);
  const list = shared.state === 'ok' ? shared.value : [];

  // Back from a sign-in for a "Can type" terminal: open it, but only when
  // this tab asked (its marker, used up here). Any page can link to
  // ?open=: without the marker the share is only shown, its Open to click.
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (opened.current || shared.state !== 'ok') return;
    const id = new URLSearchParams(location.search).get('open');
    if (id === null) return;
    opened.current = true;
    history.replaceState(null, '', location.pathname);
    // Every marker is used up here, whichever share it was for.
    const asked = takePendingOpen(tabStorage(), id);
    const s = isShareId(id) ? shared.value.find((x) => x.id === id) : undefined;
    if (s === undefined) return;
    if (asked && canOpenShared(s)) void openShared(workspace, s).catch(() => {});
    else setShown(s.id);
  }, [shared, workspace]);

  const invited = list.filter((s) => s.state === 'invited');
  const waiting = list.filter((s) => s.state === 'accepted');
  const active = list.filter((s) => s.state === 'active');
  const ended = list.filter(isOver);

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
      <PageHeader
        title="Shared with me"
        description={
          apps
            ? 'Terminals and apps other people share with you. Your own are under Terminals and Apps.'
            : 'Terminals other people share with you. Your own terminals are under Terminals.'
        }
      />
      {state === 'off' && <Alert>Sharing is not available on this Lem service.</Alert>}
      {shared.state === 'loading' && state !== 'off' && (
        <div className="flex flex-col gap-2" role="status" aria-label="Loading">
          <Skeleton className="h-16 rounded-xl" />
          <Skeleton className="h-16 rounded-xl" />
        </div>
      )}
      {shared.state === 'error' && <Alert variant="destructive">{shared.message}</Alert>}
      {shared.state === 'ok' && list.length === 0 && (
        <Card className="flex flex-col items-center gap-3 p-8 text-center">
          <span className="grid size-10 place-items-center rounded-full bg-muted" aria-hidden="true">
            <UsersThreeIcon className="size-5" />
          </span>
          <p className="font-medium">Nothing is shared with you yet.</p>
          <p className="max-w-sm text-sm text-muted-foreground">
            {apps
              ? 'When someone shares a terminal or an app with you, it appears here.'
              : 'When someone shares a terminal with you, it appears here.'}
          </p>
          <p className="max-w-sm text-sm text-muted-foreground">
            Got an invitation link? Open it while signed in.
          </p>
        </Card>
      )}
      <Group title="Invitations" count={invited.length}>
        {invited.map((s) => (
          <GranteeRow key={s.id} share={s} shown={shown === s.id} />
        ))}
      </Group>
      {sharedMore > 0 && invited.length > 0 && (
        <p className="-mt-6 text-xs text-muted-foreground">
          And {sharedMore} more {sharedMore === 1 ? 'invitation' : 'invitations'}.
        </p>
      )}
      <Group title="Waiting for the owner" count={waiting.length}>
        {waiting.map((s) => (
          <GranteeRow key={s.id} share={s} shown={shown === s.id} />
        ))}
      </Group>
      <Group title="Shared with you" count={active.length}>
        {active.map((s) => (
          <GranteeRow key={s.id} share={s} shown={shown === s.id} />
        ))}
      </Group>
      <Group title="Ended" count={ended.length}>
        {ended.map((s) => (
          <GranteeRow key={s.id} share={s} shown={shown === s.id} />
        ))}
      </Group>
    </div>
  );
}
