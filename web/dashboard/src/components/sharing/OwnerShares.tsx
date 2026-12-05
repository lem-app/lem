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
 * The owner's side of a share: one share as a row (who, role, state, and
 * what can be done with it), and the confirmation that gives an account
 * that accepted access (sharing-api.md §4.3).
 *
 * Confirming always needs a recent sign-in: the control plane answers
 * reauth_required, and the panel then offers the step-up, whose return path
 * names the share (?confirm=); coming back opens this same panel again, and
 * the owner gives access with one more click. A return path never gives
 * access by itself: a link someone else sent could carry one.
 */

import {
  CheckIcon,
  CircleNotchIcon,
  DotsThreeIcon,
  FlagIcon,
  KeyIcon,
  ProhibitIcon,
  UserCheckIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';
import { stepUpUrl } from '@/api/client';
import type { MachineSummary, ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { useLive } from '@/components/dialogs/use-live';
import { Button } from '@/components/ui/button';
import { Alert, Badge } from '@/components/ui/card';
import { MenuButton, type MenuItem } from '@/components/ui/menu';
import { engineUpdateSentence } from '@/lib/engine-features';
import { useSharing, useSharingStore } from '@/lib/share-store';
import {
  durationText,
  endText,
  failText,
  granteeName,
  isOver,
  limitText,
  machineName,
  plain,
  problemCode,
  resumePath,
  roleLine,
  ROLE_LABEL,
  stateText,
  terminalName,
  timeLeft,
} from '@/lib/sharing';
import { cn } from '@/lib/utils';
import { Identity, RoleBadge, stateVariant, stateWord, Text } from './bits';

/** What ending a share is called, by its state; null when it is over. */
export function endVerb(s: ShareItem): string | null {
  switch (s.state) {
    case 'invited':
      return 'Cancel invitation';
    case 'accepted':
      return 'Decline';
    case 'active':
      return 'Stop sharing';
    default:
      return null;
  }
}

/** The row's words after its state badge, without repeating the badge. */
function rowDetail(s: ShareItem, word: string): string | null {
  if (s.state === 'invited') return `${timeLeft(s.invite_expires_at)} to accept`;
  if (s.state === 'accepted') return 'Waiting for you to confirm';
  const full = stateText(s, 'owner');
  return full === word ? null : full;
}

/** One of the owner's shares. */
export function OwnerShareRow({
  share,
  showTerminal = false,
  onReview,
}: {
  share: ShareItem;
  /** Name the terminal and machine (lists of every terminal's shares). */
  showTerminal?: boolean;
  /** Opens the confirmation of an accepted share. */
  onReview: (s: ShareItem) => void;
}) {
  const { api } = useLem();
  const store = useSharingStore();
  const dialogs = useDialogs();
  const live = useLive();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const verb = endVerb(share);
  const who = granteeName(share);
  const over = isOver(share);
  const why = endText(share, 'owner');
  const word = stateWord(share);
  const detail = rowDetail(share, word);

  const end = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.revokeShare(share.id);
      await store?.refresh('owned');
    } catch (e) {
      if (live.current) setError(failText(e));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const items: MenuItem[] = [];
  if (verb !== null)
    items.push({ label: verb, icon: <ProhibitIcon aria-hidden="true" />, onSelect: () => void end() });
  // A report names the other party: there is one once someone accepted.
  if (share.grantee_id !== undefined)
    items.push({
      label: 'Report…',
      icon: <FlagIcon aria-hidden="true" />,
      onSelect: () => dialogs.open({ kind: 'report', share, side: 'owner' }),
    });

  return (
    <li
      className={cn('flex items-center gap-3 py-3', over && 'opacity-75')}
      data-testid={`share-${share.id}`}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {showTerminal && (
          <p className="flex min-w-0 gap-1 text-xs text-muted-foreground">
            <Text value={terminalName(share)} className="font-medium text-foreground" />
            <span aria-hidden="true">·</span>
            <Text value={machineName(share)} />
          </p>
        )}
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm">
          <Text value={who} className="font-medium" />
          {share.grantee_name !== undefined && share.grantee_email !== undefined && (
            <Text value={share.grantee_email} className="text-muted-foreground" />
          )}
        </p>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <RoleBadge role={share.role} />
          <Badge variant={stateVariant(share)}>{word}</Badge>
          {detail !== null && <span>{detail}</span>}
        </p>
        {why !== null && <p className="text-xs text-muted-foreground">{why}</p>}
        {error !== null && (
          <p role="alert" className="text-xs text-red-700">
            {error}
          </p>
        )}
      </div>
      {(share.state === 'accepted' || items.length > 0) && (
        <div className="flex shrink-0 items-center gap-1.5">
          {share.state === 'accepted' && (
            <Button size="sm" onClick={() => onReview(share)}>
              <UserCheckIcon aria-hidden="true" />
              Review
            </Button>
          )}
          {items.length > 0 && (
            <MenuButton
              size="icon-sm"
              variant="ghost"
              aria-label={`More: ${plain(who)}`}
              title="More"
              menuLabel={`More: ${plain(who)}`}
              disabled={busy}
              items={items}
            >
              {busy ? (
                <CircleNotchIcon className="animate-spin" aria-hidden="true" />
              ) : (
                <DotsThreeIcon aria-hidden="true" />
              )}
            </MenuButton>
          )}
        </div>
      )}
    </li>
  );
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

type ConfirmFail =
  | { kind: 'reauth' }
  | { kind: 'changed' }
  | { kind: 'outdated' }
  | { kind: 'offline' }
  | { kind: 'text'; text: string };

/**
 * Gives an account that accepted access: who it is, first and largest (the
 * owner's only check on who accepted a link), then what they get on which
 * terminal and machine, and for how long.
 */
export function ConfirmPanel({
  share,
  machine,
  onDone,
  onBack,
}: {
  share: ShareItem;
  /** The share's machine as the inventory has it (online, engine version). */
  machine: MachineSummary | undefined;
  onDone: (s: ShareItem) => void;
  onBack?: () => void;
}) {
  const { api, cfg } = useLem();
  const store = useSharingStore();
  const { owned } = useSharing();
  const live = useLive();
  const [busy, setBusy] = useState<'confirm' | 'decline' | null>(null);
  const [fail, setFail] = useState<ConfirmFail | null>(null);
  const offline = machine !== undefined && !machine.online;
  const alias = machine?.alias ?? machineName(share);
  const granteeId = share.grantee_id;

  const confirm = async () => {
    if (granteeId === undefined) return;
    setBusy('confirm');
    setFail(null);
    try {
      const done = await api.confirmShare(share.id, {
        grantee_id: granteeId,
        role: share.role,
        lifetime: share.lifetime,
      });
      void store?.refresh('owned');
      if (live.current) onDone(done);
    } catch (e) {
      if (!live.current) return;
      switch (problemCode(e)) {
        case 'reauth_required':
          setFail({ kind: 'reauth' });
          break;
        case 'conflict':
          setFail({ kind: 'changed' });
          void store?.refresh('owned');
          break;
        case 'engine_outdated':
          setFail({ kind: 'outdated' });
          break;
        case 'unavailable':
          setFail({ kind: 'offline' });
          break;
        case 'limit_reached':
          setFail({ kind: 'text', text: limitText('confirm', owned.state === 'ok' ? owned.value : []) });
          break;
        default:
          setFail({ kind: 'text', text: failText(e) });
      }
    } finally {
      if (live.current) setBusy(null);
    }
  };

  const decline = async () => {
    setBusy('decline');
    setFail(null);
    try {
      await api.revokeShare(share.id);
      await store?.refresh('owned');
      if (live.current) onBack?.();
    } catch (e) {
      if (live.current) setFail({ kind: 'text', text: failText(e) });
    } finally {
      if (live.current) setBusy(null);
    }
  };

  if (share.state !== 'accepted' || granteeId === undefined)
    return (
      <div className="flex flex-col gap-3">
        <Alert>
          {share.state === 'active'
            ? 'Access is given.'
            : 'This share is not waiting for you any more. It was cancelled, declined or has expired.'}
        </Alert>
        {onBack !== undefined && (
          <Button variant="outline" className="self-start" onClick={onBack}>
            Back
          </Button>
        )}
      </div>
    );

  return (
    <div className="flex flex-col gap-4" role="group" aria-label="Give access">
      <p className="text-sm text-secondary-foreground">
        This account accepted your invitation. Check that it is the person you meant
        {share.email === undefined ? ': anyone who had the link could have accepted it.' : '.'}
      </p>
      <div className="rounded-lg border-2 border-foreground/80 bg-subtle p-4" data-testid="confirm-identity">
        <Identity
          size="large"
          name={share.grantee_name ?? 'Unnamed account'}
          email={share.grantee_email}
          provider={share.grantee_provider}
          since={share.grantee_since}
        />
      </div>
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
        <Fact term="Access">
          <span className="font-medium">{ROLE_LABEL[share.role]}</span>
          <span className="block text-muted-foreground">{roleLine(share.role, plain(alias))}</span>
        </Fact>
        <Fact term="Terminal">
          <Text value={terminalName(share)} className="font-medium" />
        </Fact>
        <Fact term="Machine">
          <Text value={alias} />
        </Fact>
        <Fact term="For">{durationText(share.lifetime)} from now</Fact>
        {share.email !== undefined && (
          <Fact term="Invited">
            <Text value={share.email} />
          </Fact>
        )}
      </dl>
      {offline && (
        <p className="text-sm text-muted-foreground" id={`offline-${share.id}`}>
          <Text value={alias} /> is offline. You can give access when it is back.
        </p>
      )}
      {fail !== null && (
        <ConfirmFailure fail={fail} share={share} machine={machine} alias={alias} cfg={cfg} />
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={busy !== null || offline || fail?.kind === 'reauth'}
          aria-describedby={offline ? `offline-${share.id}` : undefined}
          onClick={() => void confirm()}
          data-autofocus
        >
          {busy === 'confirm' ? (
            <CircleNotchIcon className="animate-spin" aria-hidden="true" />
          ) : (
            <CheckIcon aria-hidden="true" />
          )}
          {busy === 'confirm' ? 'Giving access…' : fail?.kind === 'offline' ? 'Try again' : 'Give access'}
        </Button>
        <Button variant="outline" disabled={busy !== null} onClick={() => void decline()}>
          {busy === 'decline' ? (
            <CircleNotchIcon className="animate-spin" aria-hidden="true" />
          ) : (
            <XIcon aria-hidden="true" />
          )}
          Decline
        </Button>
        {onBack !== undefined && (
          <Button variant="ghost" disabled={busy !== null} onClick={onBack}>
            Back
          </Button>
        )}
      </div>
    </div>
  );
}

function ConfirmFailure({
  fail,
  share,
  machine,
  alias,
  cfg,
}: {
  fail: ConfirmFail;
  share: ShareItem;
  machine: MachineSummary | undefined;
  alias: string;
  cfg: { installCommand: string | null };
}) {
  switch (fail.kind) {
    case 'reauth':
      return (
        <Alert icon={KeyIcon}>
          <p className="font-medium">Giving access needs a recent sign-in.</p>
          <p className="mt-0.5 text-muted-foreground">
            Sign in again with your provider. You come back here to give access.
          </p>
          <Button asChild size="sm" className="mt-2.5">
            <a href={stepUpUrl(resumePath(location.pathname, { confirm: share.id }))}>
              Confirm it&apos;s you
            </a>
          </Button>
        </Alert>
      );
    case 'changed':
      return <Alert variant="destructive">This invitation changed. Review it again.</Alert>;
    case 'outdated':
      return (
        <Alert variant="warning">
          <Text value={alias} /> needs a newer Lem Engine to share terminals.{' '}
          {engineUpdateSentence(plain(alias), machine?.engine_version, cfg.installCommand)}
        </Alert>
      );
    case 'offline':
      return (
        <Alert variant="warning">
          <Text value={alias} /> is offline or did not answer. Try again once it is online.
        </Alert>
      );
    case 'text':
      return <Alert variant="destructive">{fail.text}</Alert>;
  }
}
