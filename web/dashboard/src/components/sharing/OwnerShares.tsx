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
 * reauth_required, and the panel then goes to the step-up at once, its
 * return path naming the share (?confirm=); coming back opens this same
 * panel again, and the owner gives access with one more click. A return
 * path never gives access by itself: a link someone else sent could carry
 * one. The focus starts on the dialog's heading, never on Give access.
 */

import {
  ArrowClockwiseIcon,
  CheckIcon,
  CircleNotchIcon,
  DotsThreeIcon,
  FlagIcon,
  LinkIcon,
  PlayIcon,
  ProhibitIcon,
  UserCheckIcon,
  WarningIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';
import { stepUpUrl } from '@/api/client';
import type { MachineSummary, ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { CommandBox } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { useLive } from '@/components/dialogs/use-live';
import { Button } from '@/components/ui/button';
import { Alert, Badge } from '@/components/ui/card';
import { DialogBody, DialogFooter } from '@/components/ui/dialog';
import { MenuButton, type MenuItem } from '@/components/ui/menu';
import { engineHas, engineUpdateWay, newerEngineNeeded } from '@/lib/engine-features';
import { useInventory } from '@/lib/inventory';
import { useSharing, useSharingStore } from '@/lib/share-store';
import {
  dateText,
  durationText,
  endText,
  failText,
  granteeName,
  heldOwnerText,
  isAppShare,
  isHeld,
  isOver,
  leavePage,
  limitKind,
  limitText,
  machineName,
  openSharingSettings,
  plain,
  problemCode,
  resumePath,
  roleLine,
  ROLE_LABEL,
  stateText,
  resourceName,
  timeLeft,
} from '@/lib/sharing';
import { cn } from '@/lib/utils';
import { Identity, RoleBadge, stateVariant, stateWord, Text } from './bits';

/**
 * engine_outdated for an app, in one line. An engine whose version already
 * has app sharing was refused for its session (negotiated below control
 * version 4 before an update): it needs to reconnect, not an update.
 */
export function appsOutdatedText(alias: string, engineVersion: string | undefined): string {
  return engineHas('appSharing', engineVersion)
    ? `${plain(alias)} needs to reconnect before it can share apps. Try again in a moment.`
    : `Update Lem Engine on ${plain(alias)} to share apps.`;
}

/**
 * Continue sharing (ADR-0013 §5.2, §11): the owner lets the guests of a
 * held app use the program that serves its port now. It widens access, so
 * it needs a recent sign-in: on reauth_required the page goes to the
 * step-up at once, its return path naming the share (?repin=), and coming
 * back opens the app's Share dialog with this button again, for one more
 * click; the return path never continues anything by itself. Several held
 * shares of one app (the tab's line) are continued one after another.
 */
export function ContinueSharing({
  shares,
  alias,
  className,
}: {
  shares: readonly ShareItem[];
  alias: string;
  className?: string;
}) {
  const { api } = useLem();
  const store = useSharingStore();
  const inv = useInventory();
  const live = useLive();
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setFail(null);
    // The share being continued: a refusal is about it, and the step-up's
    // return path names it (one continued before it is no longer held).
    let at: ShareItem | undefined;
    try {
      for (const s of shares) {
        at = s;
        await api.repinShare(s.id);
      }
      await store?.refresh('owned');
    } catch (e) {
      if (!live.current) return;
      switch (problemCode(e)) {
        case 'reauth_required':
          if (at !== undefined) leavePage.to(stepUpUrl(resumePath(location.pathname, { repin: at.id })));
          return;
        case 'conflict': {
          // No longer held (it came back by itself, or another tab
          // continued), or a confirm in flight: read it again.
          await store?.refresh('owned');
          if (!live.current) return;
          const list = store?.getSnapshot().owned;
          const still =
            list?.state === 'ok' && list.value.some((x) => shares.some((s) => s.id === x.id) && isHeld(x));
          setFail(still ? 'Something changed while you were looking. Try again.' : null);
          break;
        }
        case 'engine_outdated':
          setFail(appsOutdatedText(alias, inv.machine(at?.machine_id ?? '')?.engine_version));
          break;
        case 'unavailable':
          setFail(`${plain(alias)} is offline, or the app isn't running. Start the app and try again.`);
          break;
        default:
          setFail(failText(e));
      }
    } finally {
      if (live.current) setBusy(false);
    }
  };
  return (
    <div className={cn('flex flex-col items-start gap-1', className)}>
      <Button size="xs" variant="outline" className="max-md:h-11" disabled={busy} onClick={() => void run()}>
        {busy ? (
          <CircleNotchIcon className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
        ) : (
          <PlayIcon aria-hidden="true" />
        )}
        Continue sharing
      </Button>
      {fail !== null && (
        <p role="alert" className="text-xs text-red-700" data-testid="repin-failed">
          {fail}
        </p>
      )}
    </div>
  );
}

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
  if (s.state === 'accepted') return 'Waiting for you to give access';
  const full = stateText(s, 'owner');
  return full === word ? null : full;
}

/** One of the owner's shares. */
export function OwnerShareRow({
  share,
  showTerminal = false,
  alias,
  port,
  onReview,
  onNewLink,
}: {
  share: ShareItem;
  /** Name the terminal or app and machine (lists of every share). */
  showTerminal?: boolean;
  /** The machine's name as the inventory has it (else the share's). */
  alias?: string;
  /** The app's port as the inventory has it (when the share has no upstream). */
  port?: number;
  /** Opens the confirmation of an accepted share. */
  onReview: (s: ShareItem) => void;
  /** An invitation's link was lost: cancel it and make another. */
  onNewLink?: (s: ShareItem) => void;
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
  if (share.state === 'invited' && onNewLink !== undefined)
    items.push({
      label: 'New link (the old one stops working)',
      icon: <LinkIcon aria-hidden="true" />,
      onSelect: () => onNewLink(share),
    });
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
            <Text value={resourceName(share)} className="font-medium text-foreground" />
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
        {isHeld(share) && (
          <p className="text-xs font-medium text-amber-800" data-testid="share-held">
            {heldOwnerText(share, port)}
          </p>
        )}
        {error !== null && (
          <p role="alert" className="text-xs text-red-700">
            {error}
          </p>
        )}
        {isHeld(share) && (
          <ContinueSharing shares={[share]} alias={alias ?? machineName(share)} className="mt-1" />
        )}
      </div>
      {(share.state === 'accepted' || items.length > 0) && (
        <div className="flex shrink-0 items-center gap-1.5">
          {share.state === 'accepted' && (
            <Button size="sm" className="max-md:h-11" onClick={() => onReview(share)}>
              <UserCheckIcon aria-hidden="true" />
              Review
            </Button>
          )}
          {items.length > 0 && (
            <MenuButton
              size="icon-sm"
              variant="ghost"
              className="max-md:size-11"
              aria-label={`More: ${plain(who)}`}
              title="More"
              menuLabel={`More: ${plain(who)}`}
              disabled={busy}
              items={items}
            >
              {busy ? (
                <CircleNotchIcon className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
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
  | { kind: 'gone' }
  | { kind: 'changed' }
  | { kind: 'outdated' }
  | { kind: 'offline' }
  | { kind: 'limit'; text: string }
  | { kind: 'text'; text: string };

const WEEK_MS = 7 * 24 * 3600 * 1000;

/** "today", "yesterday", "3 days ago". */
function createdText(since: number, now: number): string {
  const days = Math.floor((now - since) / (24 * 3600 * 1000));
  if (days < 1) return 'today';
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

/**
 * Whether an acceptance looks like a scam's: "Can type", from an account
 * with no verified email or one made in the last 7 days. The confirmation
 * then warns, and Decline is the main button.
 */
export function riskyAcceptance(s: ShareItem, now: number = Date.now()): boolean {
  if (s.role !== 'terminal.typist') return false;
  // An age not given counts as new: nothing says otherwise.
  const fresh = s.grantee_since === undefined || now - s.grantee_since < WEEK_MS;
  return s.grantee_email === undefined || fresh;
}

/** The warning's facts, as they are for this account. */
function riskFacts(s: ShareItem, now: number): string {
  const noEmail = s.grantee_email === undefined;
  const age =
    s.grantee_since === undefined
      ? null
      : now - s.grantee_since < WEEK_MS
        ? `was created ${createdText(s.grantee_since, now)}`
        : '';
  const unknown = "Lem doesn't know when this account was created.";
  if (noEmail)
    return age === null
      ? `This account has no verified email. ${unknown}`
      : age !== ''
        ? `This account has no verified email and ${age}.`
        : 'This account has no verified email.';
  return age === null ? unknown : `This account ${age}.`;
}

/**
 * Gives an account that accepted access: who it is, first and largest (the
 * owner's only check on who accepted a link), then what they get on which
 * terminal and machine, and until when. Its buttons are the dialog's
 * footer: Back, Decline, Give access. An acceptance that looks like a
 * scam's (riskyAcceptance) is warned about, and Decline is the main button.
 */
export function ConfirmPanel({
  share,
  machine,
  signedIn = false,
  onDone,
  onBack,
  onClose,
}: {
  share: ShareItem;
  /** The share's machine as the inventory has it (online, engine version). */
  machine: MachineSummary | undefined;
  /** Back from the sign-in: Give access will not ask for it again. */
  signedIn?: boolean;
  onDone: (s: ShareItem) => void;
  onBack?: () => void;
  onClose: () => void;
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
  const now = Date.now();
  const risky = riskyAcceptance(share, now);
  const app = isAppShare(share);
  const who = granteeName(share);
  // An app's engine that has app sharing but was refused needs only to
  // reconnect: Give access stays, to try again in a moment.
  const reconnect = app && engineHas('appSharing', machine?.engine_version);
  const blocked =
    (fail?.kind === 'outdated' && !reconnect) || fail?.kind === 'limit' || fail?.kind === 'gone';
  // "You'll sign in again first.", while Give access is there to press.
  const signInHint = !signedIn && fail?.kind !== 'gone';

  const confirm = async () => {
    // One confirm at a time: the CP refuses a second (conflict).
    if (granteeId === undefined || busy !== null) return;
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
          // Straight to the sign-in; it comes back to this confirmation.
          leavePage.to(stepUpUrl(resumePath(location.pathname, { confirm: share.id })));
          return;
        case 'conflict': {
          // The share changed, or another confirm got there first: shown
          // again as it is now, never given with values not shown.
          await store?.refresh('owned');
          if (!live.current) return;
          const list = store?.getSnapshot().owned;
          const s = list?.state === 'ok' ? list.value.find((x) => x.id === share.id) : undefined;
          setFail(s === undefined || s.state !== 'accepted' ? { kind: 'gone' } : { kind: 'changed' });
          break;
        }
        case 'engine_outdated':
          setFail({ kind: 'outdated' });
          break;
        case 'unavailable':
          setFail({ kind: 'offline' });
          break;
        case 'limit_reached': {
          const list = owned.state === 'ok' ? owned.value : [];
          const text = limitText(
            'confirm',
            list,
            { machineId: share.machine_id, resourceId: share.resource },
            e,
          );
          setFail(
            limitKind('confirm', e, list) === 'active' ? { kind: 'limit', text } : { kind: 'text', text },
          );
          break;
        }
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
      if (live.current) (onBack ?? onClose)();
    } catch (e) {
      if (live.current) setFail({ kind: 'text', text: failText(e) });
    } finally {
      if (live.current) setBusy(null);
    }
  };

  if (share.state !== 'accepted' || granteeId === undefined)
    return (
      <>
        <DialogBody className="pb-5">
          <Alert>
            {share.state === 'active'
              ? 'Access is given.'
              : 'This invitation was cancelled, declined or has expired. Nothing was shared.'}
          </Alert>
        </DialogBody>
        <DialogFooter>
          {onBack !== undefined && (
            <Button variant="ghost" onClick={onBack}>
              Back
            </Button>
          )}
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </>
    );

  return (
    <>
      <DialogBody>
        <div className="flex flex-col gap-4" role="group" aria-label="Give access">
          <p className="text-sm text-secondary-foreground" role="status">
            {share.email === undefined ? (
              'Anyone with the link could have accepted it. Give access only if this is the person you sent it to.'
            ) : (
              <>
                This account signed in with <Text value={share.email} className="font-medium" />, the address
                you invited.
              </>
            )}
          </p>
          <div
            className="rounded-lg border-2 border-foreground/80 bg-subtle p-4"
            data-testid="confirm-identity"
          >
            <Identity
              size="large"
              name={share.grantee_name ?? 'Unnamed account'}
              email={share.grantee_email}
              provider={share.grantee_provider}
              since={share.grantee_since}
            />
            {share.email !== undefined && (
              <p className="mt-2 border-t border-border pt-2 text-sm text-muted-foreground">
                Invited: <Text value={share.email} />
              </p>
            )}
          </div>
          {share.role === 'terminal.typist' && (
            <p className="text-sm" data-testid="confirm-typist-line">
              <Text value={who} className="font-medium" /> will be able to run any command as you on{' '}
              <Text value={alias} />, read and change your files, and open your other terminals there.
            </p>
          )}
          {app && (
            <p className="text-sm" data-testid="confirm-app-line">
              <Text value={who} className="font-medium" /> will be able to use{' '}
              <Text value={resourceName(share)} /> as you can from <Text value={alias} />. The app sees their
              visits as yours.
            </p>
          )}
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
            <Fact term="Access">
              <span className="font-medium">{ROLE_LABEL[share.role]}</span>
              {share.role !== 'terminal.typist' && (
                <span className="block text-muted-foreground">{roleLine(share.role, plain(alias))}</span>
              )}
            </Fact>
            <Fact term={app ? 'App' : 'Terminal'}>
              <Text value={resourceName(share)} className="font-medium" />
            </Fact>
            <Fact term="Machine">
              <Text value={alias} />
            </Fact>
            <Fact term="Until">
              {dateText(now + share.lifetime * 1000)} ({durationText(share.lifetime)})
            </Fact>
          </dl>
          {risky && (
            <Alert variant="warning" icon={WarningIcon} data-testid="confirm-risk">
              <p className="font-medium">Lem can&apos;t tell you who this is.</p>
              <p className="mt-0.5">
                {riskFacts(share, now)} Give access only if you sent the link to this person yourself. Never
                give access because someone contacted you offering help or support.
              </p>
            </Alert>
          )}
          {offline && (
            <p className="text-sm text-muted-foreground" id={`offline-${share.id}`}>
              <Text value={alias} /> is offline. You can give access when it is back.
            </p>
          )}
          {fail !== null && (
            <ConfirmFailure
              fail={fail}
              machine={machine}
              alias={alias}
              cfg={cfg}
              app={app}
              onSettings={() => {
                onClose();
                openSharingSettings();
              }}
            />
          )}
        </div>
      </DialogBody>
      {/* Above the buttons, never in their row: a line under Give access
          lifted it off the others' baseline. */}
      {signInHint && (
        <p
          id={`signin-${share.id}`}
          className="shrink-0 px-5 pt-3 text-center text-xs text-muted-foreground sm:text-right"
          data-testid="signin-hint"
        >
          You&apos;ll sign in again first.
        </p>
      )}
      <DialogFooter className={signInHint ? 'pt-2' : undefined}>
        {onBack !== undefined && (
          <Button variant="ghost" disabled={busy !== null} onClick={onBack}>
            Back
          </Button>
        )}
        {fail?.kind === 'gone' ? (
          <Button onClick={onClose}>Close</Button>
        ) : (
          <>
            <Button
              variant={risky ? 'default' : 'outline'}
              // The main button is on top of a phone's stacked buttons.
              className={risky ? 'max-sm:order-last' : undefined}
              disabled={busy !== null}
              onClick={() => void decline()}
            >
              {busy === 'decline' ? (
                <CircleNotchIcon className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : (
                <XIcon aria-hidden="true" />
              )}
              Decline
            </Button>
            <Button
              variant={risky ? 'outline' : 'default'}
              disabled={busy !== null || offline || blocked}
              aria-describedby={
                offline ? `offline-${share.id}` : signInHint ? `signin-${share.id}` : undefined
              }
              onClick={() => void confirm()}
              data-testid="give-access"
            >
              {busy === 'confirm' ? (
                <CircleNotchIcon className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : fail?.kind === 'offline' ? (
                <ArrowClockwiseIcon aria-hidden="true" />
              ) : (
                <CheckIcon aria-hidden="true" />
              )}
              {busy === 'confirm' ? 'Giving access…' : fail?.kind === 'offline' ? 'Try again' : 'Give access'}
            </Button>
          </>
        )}
      </DialogFooter>
    </>
  );
}

function ConfirmFailure({
  fail,
  machine,
  alias,
  cfg,
  app,
  onSettings,
}: {
  fail: ConfirmFail;
  machine: MachineSummary | undefined;
  alias: string;
  cfg: { installCommand: string | null };
  /** An app share: given only to a running app, on an engine at v4. */
  app: boolean;
  onSettings: () => void;
}) {
  switch (fail.kind) {
    case 'gone':
      return (
        <Alert variant="destructive">
          This invitation was cancelled, declined or has expired. Nothing was shared.
        </Alert>
      );
    case 'changed':
      return (
        <Alert variant="warning">
          This invitation changed while you were looking. Check it again, then give access.
        </Alert>
      );
    case 'outdated':
      return (
        <EngineOutdated
          alias={alias}
          engineVersion={machine?.engine_version}
          cfg={cfg}
          then="give access"
          apps={app}
        />
      );
    case 'offline':
      // An app is given only while it runs: the engine pins the program
      // that serves its port then (ADR-0013 §5.2).
      return app ? (
        <Alert variant="warning" data-testid="confirm-unavailable">
          Couldn&apos;t finish. <Text value={alias} /> is offline, or the app isn&apos;t running. Start the
          app and try again.
        </Alert>
      ) : (
        <Alert variant="warning">Couldn&apos;t finish. Try again.</Alert>
      );
    case 'limit':
      return (
        <Alert variant="destructive">
          <p>{fail.text}</p>
          <Button size="sm" variant="outline" className="mt-2.5 max-md:h-11" onClick={onSettings}>
            Open Sharing settings
          </Button>
        </Alert>
      );
    case 'text':
      return <Alert variant="destructive">{fail.text}</Alert>;
  }
}

/** "alpha runs an older Lem Engine that can't share terminals. Update it on
 * alpha, then …:" with the command to copy. For an app, with the versions
 * when the engine's is known (ADR-0013 §10.1): "alpha runs Lem Engine
 * v0.1.8. Sharing apps needs v0.1.9 or later." */
export function EngineOutdated({
  alias,
  engineVersion,
  cfg,
  then,
  apps = false,
}: {
  alias: string;
  engineVersion: string | undefined;
  cfg: { installCommand: string | null };
  then: string;
  apps?: boolean;
}) {
  const way = engineUpdateWay(engineVersion, cfg.installCommand);
  const need = apps ? newerEngineNeeded('appSharing', engineVersion) : null;
  // Refused, yet its version has app sharing: its session predates the
  // update. Reconnecting fixes it; no update to offer.
  if (apps && engineHas('appSharing', engineVersion))
    return (
      <Alert variant="warning" data-testid="engine-outdated">
        <p>
          <Text value={alias} /> needs to reconnect before it can share apps. Try again in a moment.
        </p>
      </Alert>
    );
  return (
    <Alert variant="warning" data-testid="engine-outdated">
      <p>
        {need !== null && engineVersion !== undefined ? (
          <>
            <Text value={alias} /> runs Lem Engine <Text value={engineVersion} />. Sharing apps needs {need}{' '}
            or later.{' '}
          </>
        ) : (
          <>
            <Text value={alias} /> runs an older Lem Engine that can&apos;t share{' '}
            {apps ? 'apps' : 'terminals'}.{' '}
          </>
        )}
        {way.command !== null ? (
          <>
            Update it on <Text value={alias} />, then {then}:
          </>
        ) : (
          <>
            Run the Lem installer again on <Text value={alias} />, then {then}.
          </>
        )}
      </p>
      {way.command !== null && <CommandBox command={way.command} className="mt-2" />}
    </Alert>
  );
}
