// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A return path (?confirm=) never gives access by itself: a link someone else sent could carry one.
// The focus starts on the dialog's heading, never on Give access.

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
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CommandBox } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import { Alert, Badge } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import { DialogBody, DialogFooter } from '@lem/design-system/react/dialog';
import { MenuButton, type MenuItem } from '@lem/design-system/react/menu';
import type { MachineSummary, ShareItem } from '@/api/types';
import { useLem, useLock } from '@/app-context';
import { UnlockCard } from '@/components/lock/UnlockCard';
import { useDialogs } from '@/components/dialogs/controller';
import { useLive } from '@/components/dialogs/use-live';
import { engineHas, engineUpdateWay, newerEngineNeeded } from '@/lib/engine-features';
import { useInventory } from '@/lib/inventory';
import { useSharing, useSharingStore } from '@/lib/share-store';
import { useToast } from '@/lib/toasts';
import {
  continueShare,
  giveShare,
  GUEST_LINE,
  keepable,
  keepShare,
  machineEnded,
  machineWord,
  needsTouch,
  NOT_ENDED,
  OFFLINE,
  seen,
  shareEnd,
  shareTrouble,
  UNCONFIRMED,
  underLock,
  type KeptShare,
  type OnMachine,
} from '@/lock/shares';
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
  tabStorage,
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
import { stepUp } from '@/session/step-up';
import { Identity, RoleBadge, stateVariant, stateWord, Text } from './bits';

// An engine whose version already has app sharing was refused for a session negotiated before
// its update: it needs to reconnect, not an update.
export function appsOutdatedText(alias: string, engineVersion: string | undefined): string {
  return engineHas('appSharing', engineVersion)
    ? `${plain(alias)} needs to reconnect before it can share apps. Try again in a moment.`
    : `Update Lem Engine on ${plain(alias)} to share apps.`;
}

// It widens access, so it needs a recent sign-in; the step-up's return path (?repin=) never
// continues anything by itself.
export function ContinueSharing({
  shares,
  alias,
  again,
  className,
}: {
  shares: readonly ShareItem[];
  alias: string;
  // One that ended when Lock changed, with the end the row shows: proven again instead.
  again?: KeptShare;
  className?: string;
}) {
  const lem = useLem();
  const store = useSharingStore();
  const inv = useInventory();
  const live = useLive();
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setFail(null);
    let at: ShareItem | undefined;
    try {
      for (const s of shares) {
        at = s;
        if (again !== undefined) await keepShare(lem, again);
        else await continueShare(lem, s);
      }
      await store?.refresh('owned');
    } catch (e) {
      if (!live.current) return;
      switch (problemCode(e)) {
        case 'reauth_required':
          if (at !== undefined) stepUp(tabStorage(), resumePath(location.pathname, { repin: at.id }));
          return;
        case 'conflict': {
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
          setFail(shareTrouble(e, at !== undefined && isAppShare(at)));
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
        {again === undefined ? 'Continue sharing' : 'Share again'}
      </Button>
      {fail !== null && (
        <p role="alert" className="text-xs text-red-700" data-testid="repin-failed">
          {fail}
        </p>
      )}
    </div>
  );
}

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

function rowDetail(s: ShareItem, word: string): string | null {
  if (s.state === 'invited') return `${timeLeft(s.invite_expires_at)} to accept`;
  if (s.state === 'accepted') return 'Waiting for you to give access';
  const full = stateText(s, 'owner');
  return full === word ? null : full;
}

// What the machine's own word adds, in place of what the control plane says of the time left.
function lockDetail(s: ShareItem, on: OnMachine, there: boolean): string | null {
  switch (on) {
    case 'ended': {
      const k = keepable(s);
      if (k === 'over') return 'Access expired';
      if (k === 'late') return 'Its end is too far off to share it again. Invite them again.';
      return `Would end ${dateText(k.end)}`;
    }
    case 'unconfirmed':
      return there ? '' : OFFLINE;
    case 'maybe':
      return `The guest may have access until ${dateText(s.not_after ?? 0)}`;
    case 'lingers':
      return `Still open on the machine, until ${dateText(s.not_after ?? 0)}`;
    default:
      return null;
  }
}

export function OwnerShareRow({
  share,
  showTerminal = false,
  alias,
  port,
  on = 'told',
  waits,
  onReview,
  onNewLink,
}: {
  share: ShareItem;
  showTerminal?: boolean;
  // What the machine has signed of it, where Lock is on.
  on?: OnMachine;
  // The control plane still waits for the owner to give access.
  waits?: ShareItem;
  alias?: string;
  port?: number;
  onReview: (s: ShareItem) => void;
  onNewLink?: (s: ShareItem) => void;
}) {
  const { api, lock } = useLem();
  const store = useSharingStore();
  const dialogs = useDialogs();
  const live = useLive();
  const toast = useToast();
  const review = waits ?? (share.state === 'accepted' ? share : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const verb = endVerb(share);
  const who = granteeName(share);
  const over = isOver(share);
  const held = isHeld(share) && (on === 'told' || on === 'open');
  const why = endText(share, 'owner');
  const machine = alias ?? machineName(share);
  const vague = on === 'unconfirmed' || on === 'maybe';
  const word = on === 'ended' ? 'Ended' : vague ? 'Not confirmed' : stateWord(share);
  const stands = lock.view.machines.get(share.machine_id)?.stands;
  const there = stands !== 'offline' && stands !== 'changed';
  const detail = lockDetail(share, on, there) ?? rowDetail(share, word);
  const again = on === 'ended' ? keepable(share) : null;

  const end = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.revokeShare(share.id);
      await store?.refresh('owned');
      if (underLock(lock.view, share.machine_id)) {
        if (await machineEnded(lock, share.machine_id, share.id)) return;
        // The control plane may have dropped the row meanwhile.
        if (live.current) setError(NOT_ENDED);
        else toast({ text: NOT_ENDED, tone: 'warning' });
      }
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
          <Badge variant={on === 'ended' || vague ? 'muted' : stateVariant(share)}>{word}</Badge>
          {detail !== null && detail !== '' && <span>{detail}</span>}
        </p>
        {why !== null && <p className="text-xs text-muted-foreground">{why}</p>}
        {held && (
          <p className="text-xs font-medium text-amber-800" data-testid="share-held">
            {heldOwnerText(share, port)}
          </p>
        )}
        {error !== null && (
          <p role="alert" className="text-xs text-red-700">
            {error}
          </p>
        )}
        {held && <ContinueSharing shares={[share]} alias={machine} className="mt-1" />}
        {again !== null && typeof again !== 'string' && (
          <ContinueSharing shares={[share]} alias={machine} again={again} className="mt-1" />
        )}
      </div>
      {(review !== null || items.length > 0) && (
        <div className="flex shrink-0 items-center gap-1.5">
          {review !== null && (
            <Button size="sm" className="max-md:h-11" onClick={() => onReview(review)}>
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

const termsKey = (s: ShareItem): string =>
  JSON.stringify([s.id, s.machine_id, s.resource, s.grantee_id, s.role, s.lifetime]);

// The time, as often as the date on the screen changes: what is signed is the end shown.
function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

type ConfirmFail =
  | { kind: 'gone' }
  | { kind: 'changed' }
  | { kind: 'outdated' }
  | { kind: 'offline' }
  | { kind: 'limit'; text: string }
  | { kind: 'text'; text: string };

const WEEK_MS = 7 * 24 * 3600 * 1000;

function createdText(since: number, now: number): string {
  const days = Math.floor((now - since) / (24 * 3600 * 1000));
  if (days < 1) return 'today';
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

export function riskyAcceptance(s: ShareItem, now: number = Date.now()): boolean {
  if (s.role !== 'terminal.typist') return false;
  // An age not given counts as new: nothing says otherwise.
  const fresh = s.grantee_since === undefined || now - s.grantee_since < WEEK_MS;
  return s.grantee_email === undefined || fresh;
}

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

// An invitation that waits no more. That nothing was shared is the control plane's word, and under Lock
// the machine may say otherwise.
export function Gone({ machineId, shareId }: { machineId: string; shareId: string }) {
  const { lock } = useLem();
  const view = useLock();
  const why = 'This invitation was cancelled, declined or has expired.';
  if (!underLock(view, machineId)) return `${why} Nothing was shared.`;
  const w = machineWord(lock, machineId, shareId);
  return w !== null && w.sure && w.open
    ? `${why} The machine still lets this guest in: stop it in your sharing list.`
    : `${why} The machine hasn't confirmed that nothing was shared.`;
}

export function ConfirmPanel({
  share,
  signedIn = false,
  onDone,
  onBack,
  onClose,
}: {
  share: ShareItem;
  signedIn?: boolean;
  onDone: (s: ShareItem) => void;
  onBack?: () => void;
  onClose: () => void;
}) {
  const lem = useLem();
  const { api, cfg, lock } = lem;
  const view = useLock();
  const store = useSharingStore();
  const { owned } = useSharing();
  const inv = useInventory();
  // By the share itself: what is named is what is signed for.
  const machine = inv.machine(share.machine_id);
  const live = useLive();
  const [busy, setBusy] = useState<'confirm' | 'decline' | null>(null);
  const toast = useToast();
  const [fail, setFail] = useState<ConfirmFail | null>(null);
  const offline = machine !== undefined && !machine.online;
  const alias = machine?.alias ?? machineName(share);
  const granteeId = share.grantee_id;
  const now = useMinute();
  const locked = underLock(view, share.machine_id);
  // Under a lock that is over, or not read, no touch helps: the press asks, and says what stopped it.
  const mustUnlock = locked && needsTouch(view, share.machine_id);
  const until = shareEnd(share.role, share.lifetime, now);
  // Under Lock the machine takes what this page signs, so a share swapped behind the panel is shown again
  // before it counts. With Lock off the control plane's own check does this.
  const shown = useRef(termsKey(share));
  const risky = riskyAcceptance(share, now);
  const app = isAppShare(share);
  const who = granteeName(share);
  const reconnect = app && engineHas('appSharing', machine?.engine_version);
  // On a phone the end of the dialog is out of sight, and with it why nothing happened.
  const failed = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (fail !== null) failed.current?.scrollIntoView?.({ block: 'nearest' });
  }, [fail]);
  const blocked =
    (fail?.kind === 'outdated' && !reconnect) || fail?.kind === 'limit' || fail?.kind === 'gone';
  const signInHint = !signedIn && fail?.kind !== 'gone';

  const confirm = async () => {
    // One confirm at a time: the CP refuses a second (conflict).
    if (granteeId === undefined || busy !== null) return;
    if (locked && shown.current !== termsKey(share)) {
      shown.current = termsKey(share);
      setFail({ kind: 'changed' });
      return;
    }
    setBusy('confirm');
    setFail(null);
    try {
      const done = await giveShare(lem, { share: { ...share, grantee_id: granteeId }, end: until });
      void store?.refresh('owned');
      if (live.current) onDone(done);
    } catch (e) {
      if (!live.current) return;
      switch (problemCode(e)) {
        case 'reauth_required':
          stepUp(tabStorage(), resumePath(location.pathname, { confirm: share.id }));
          return;
        case 'conflict': {
          // The share changed, or another confirm got there first: shown again as it is now, never
          // given
          // with values not shown.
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
          setFail({ kind: 'text', text: shareTrouble(e, app) });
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
      if (underLock(lock.view, share.machine_id) && !(await machineEnded(lock, share.machine_id, share.id))) {
        toast({ text: `Declined. ${NOT_ENDED}`, tone: 'warning' });
        void store?.refresh('owned');
        if (live.current) (onBack ?? onClose)();
        return;
      }
      await store?.refresh('owned');
      if (live.current) (onBack ?? onClose)();
    } catch (e) {
      if (live.current) setFail({ kind: 'text', text: failText(e) });
    } finally {
      if (live.current) setBusy(null);
    }
  };

  if (share.state !== 'accepted' || granteeId === undefined) {
    const { on } = seen(share, lock);
    return (
      <>
        <DialogBody className="pb-5">
          <Alert>
            {on === 'unconfirmed' || on === 'ended' || on === 'maybe' ? (
              UNCONFIRMED
            ) : share.state === 'active' ? (
              'Access is given.'
            ) : (
              <Gone machineId={share.machine_id} shareId={share.id} />
            )}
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
  }

  return (
    <>
      {/* On a low screen the dialog scrolls as a whole: beside the buttons nothing is left of the body. */}
      <DialogBody className="[@media(max-height:480px)]:shrink-0">
        <div className="flex flex-col gap-4" role="group" aria-label="Give access">
          {mustUnlock && <UnlockCard bare machineId={share.machine_id} />}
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
              {locked
                ? dateText(until)
                : `${dateText(now + share.lifetime * 1000)} (${durationText(share.lifetime)})`}
            </Fact>
          </dl>
          {locked && (
            <p className="text-sm text-muted-foreground" data-testid="guest-line">
              {GUEST_LINE}
            </p>
          )}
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
          <div ref={failed} className="empty:hidden">
            {fail !== null && (
              <ConfirmFailure
                fail={fail}
                share={share}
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
        </div>
      </DialogBody>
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
              disabled={busy !== null || offline || blocked || mustUnlock}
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
  share,
  machine,
  alias,
  cfg,
  app,
  onSettings,
}: {
  fail: ConfirmFail;
  share: ShareItem;
  machine: MachineSummary | undefined;
  alias: string;
  cfg: { installCommand: string | null };
  app: boolean;
  onSettings: () => void;
}) {
  switch (fail.kind) {
    case 'gone':
      return (
        <Alert variant="destructive">
          <Gone machineId={share.machine_id} shareId={share.id} />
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
      // An app is given only while it runs: the engine pins the program that serves its port then.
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
