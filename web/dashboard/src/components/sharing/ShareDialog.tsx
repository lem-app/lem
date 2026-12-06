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
 * Share a terminal (docs/design/sharing.md §3.1-§3.3). Once the terminal
 * has anyone, the people and invitations come first, and the form waits
 * behind Add people. The form: invite by email (the default) or create a
 * link, each said plainly; "Can view" or "Can type", each in one line; how
 * long access lasts. An engine too old to share is said before anything is
 * made. "Can type" first says what it hands over (§3.2). "Can type", and
 * any invitation by email, needs a recent sign-in: the form is kept in this
 * tab (never the URL) across it, and comes back filled in. The link is
 * shown once, to copy or share; the owner sends it. An invitation by email
 * gives access as soon as its invitee accepts it (ADR-0010 §18), so the
 * sign-in to make it is the owner's yes; one by link waits for the confirm
 * step, which ends with what was given.
 *
 * Each step change moves the focus to the dialog's heading (useStepFocus):
 * the control that had it goes with the step before.
 */

import {
  CheckIcon,
  CircleNotchIcon,
  CopyIcon,
  EnvelopeSimpleIcon,
  LinkIcon,
  PaperPlaneTiltIcon,
  PlusIcon,
  ShareNetworkIcon,
  WarningIcon,
} from '@phosphor-icons/react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { stepUpUrl } from '@/api/client';
import type { ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert, FieldError, Input, Label, Select, Skeleton } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { newerEngineNeeded } from '@/lib/engine-features';
import { useInventory } from '@/lib/inventory';
import { usePoll, useSharing, useSharingStore } from '@/lib/share-store';
import {
  DEFAULT_LIFETIME,
  durationText,
  expiryHint,
  failText,
  dateText,
  granteeName,
  invitationLink,
  leavePage,
  isOver,
  isPending,
  lifetimes,
  limitKind,
  limitText,
  openSharingSettings,
  plain,
  problemCode,
  resumePath,
  roleLine,
  ROLE_LABEL,
  saveDraft,
  tabStorage,
  terminalName,
  TERMINAL_ROLES,
  type TerminalRole,
} from '@/lib/sharing';
import { cn } from '@/lib/utils';
import type { DialogProps } from '@/components/dialogs/controller';
import { useLive } from '@/components/dialogs/use-live';
import { Text, useStepFocus } from './bits';
import { ConfirmPanel, EngineOutdated, OwnerShareRow } from './OwnerShares';

/** How long a share that ended stays in the dialog's list. */
const RECENT_MS = 14 * 24 * 3600 * 1000;

/** A plausible address; the control plane decides. */
const looksLikeEmail = (s: string): boolean => /^[^\s@]+@[^\s@]+$/.test(s);

const isTerminalRole = (r: string): r is TerminalRole => (TERMINAL_ROLES as readonly string[]).includes(r);

type Step =
  | { name: 'form' }
  | { name: 'warn' }
  | { name: 'created'; share: ShareItem; link: string }
  | { name: 'confirm'; shareId: string }
  | { name: 'given'; share: ShareItem };

type Mode = 'email' | 'link';

interface Terms {
  email: string;
  role: TerminalRole;
  lifetime: number;
}

/** A refusal, and whether to point at every invitation (Settings). */
interface Failure {
  text: string;
  settings?: boolean;
}

/** The owner's open shares, as a key: a limit refusal holds while it is
 * the same. */
const openKey = (all: readonly ShareItem[]): string =>
  all
    .filter(isPending)
    .map((s) => s.id)
    .join(',');

export function ShareDialog({ request, close }: DialogProps<'share'>) {
  const { api, cfg } = useLem();
  const inv = useInventory();
  const store = useSharingStore();
  const { owned } = useSharing();
  usePoll('owned');
  const live = useLive();
  const { machineId, terminalId, draft } = request;
  const [step, setStep] = useState<Step>(
    request.confirm !== undefined
      ? { name: 'confirm', shareId: request.confirm }
      : draft?.role === 'terminal.typist'
        ? { name: 'warn' }
        : { name: 'form' },
  );
  // Back from the sign-in an invitation by email asked for: the form, filled in.
  const [resumed, setResumed] = useState(draft !== undefined && draft.role !== 'terminal.typist');
  const [mode, setMode] = useState<Mode>(draft !== undefined && draft.email === '' ? 'link' : 'email');
  const [email, setEmail] = useState(draft?.email ?? '');
  const [role, setRole] = useState<TerminalRole>(draft?.role ?? 'terminal.viewer');
  const [lifetime, setLifetime] = useState<number>(draft?.lifetime ?? DEFAULT_LIFETIME['terminal.viewer']);
  const [adding, setAdding] = useState<boolean | null>(draft !== undefined ? true : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [limited, setLimited] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const ids = useId();
  const heading = useStepFocus<HTMLHeadingElement>(step.name);

  const machine = inv.machine(machineId);
  const list = inv.resources[machineId];
  const terminal =
    list?.state === 'ok'
      ? list.value.resources.find((r) => r.ref.kind === 'terminal' && r.ref.id === terminalId)
      : undefined;
  const all = owned.state === 'ok' ? owned.value : [];
  const mine = all.filter((s) => s.machine_id === machineId && s.resource === terminalId);
  const mineOpen = mine.filter((s) => !isOver(s));
  const label = terminal?.label ?? mine[0]?.resource_label ?? 'Terminal';
  const alias = machine?.alias ?? mine[0]?.machine_alias ?? 'your machine';
  const target = mode === 'email' ? email.trim() : '';
  const who = target === '' ? 'the person you send the link to' : target;
  const outdated = newerEngineNeeded('sharing', machine?.engine_version) !== null;
  const showForm = adding ?? (owned.state !== 'ok' || mineOpen.length === 0);
  const blocked = limited !== null && limited === openKey(all);

  const pickRole = (r: TerminalRole) => {
    setRole(r);
    setLifetime(DEFAULT_LIFETIME[r]);
  };

  /** Fills the form with `t` again (a failed new link). */
  const refill = (t: Terms) => {
    setMode(t.email === '' ? 'link' : 'email');
    setEmail(t.email);
    setRole(t.role);
    setLifetime(t.lifetime);
    setAdding(true);
  };

  const create = async (t: Terms, renewed = false) => {
    setBusy(true);
    setError(null);
    setResumed(false);
    try {
      const out = await api.createShare({
        machine_id: machineId,
        resource: terminalId,
        role: t.role,
        lifetime: t.lifetime,
        ...(t.email === '' ? {} : { email: t.email }),
      });
      void store?.refresh('owned');
      if (live.current)
        setStep({ name: 'created', share: out.share, link: invitationLink(cfg.cpOrigin, out.token) });
    } catch (err) {
      if (!live.current) return;
      const before = renewed ? "The old link was cancelled, but a new one couldn't be made. " : '';
      let f: Failure;
      switch (problemCode(err)) {
        case 'reauth_required':
          // The form waits in this tab; the sign-in comes back to it.
          saveDraft(tabStorage(), { machineId, terminalId, ...t });
          leavePage.to(stepUpUrl(resumePath(location.pathname, { share: 'resume' })));
          return;
        case 'limit_reached': {
          const kind = limitKind('create', err, all, { machineId, terminalId });
          f = {
            text: before + limitText('create', all, { machineId, terminalId }, err),
            settings: kind === 'pending',
          };
          setLimited(openKey(all));
          break;
        }
        case 'not_found':
          f = {
            text: `${before}${plain(label)} is no longer on ${plain(alias)}, or ${plain(alias)} has not reported it yet.`,
          };
          break;
        case 'engine_outdated':
          f = { text: `${before}${plain(alias)} runs an older Lem Engine that can't share terminals.` };
          break;
        case 'bad_request':
          f = {
            text: before + (t.email === '' ? failText(err) : 'Check the email address, then try again.'),
          };
          break;
        default:
          f = { text: before + failText(err) };
      }
      if (renewed) refill(t);
      setError(f);
      setStep({ name: 'form' });
    } finally {
      if (live.current) setBusy(false);
    }
  };

  /** New link: the old invitation is cancelled, then one with the same
   * terms is made (the client does both: there is no reissue). */
  const renew = async (old: ShareItem) => {
    if (!isTerminalRole(old.role)) return;
    const t: Terms = { email: old.email ?? '', role: old.role, lifetime: old.lifetime };
    setBusy(true);
    setError(null);
    try {
      await api.revokeShare(old.id);
    } catch (err) {
      if (live.current) {
        setError({ text: `Couldn't cancel the old link. ${failText(err)}` });
        setBusy(false);
      }
      return;
    }
    void store?.refresh('owned');
    if (!live.current) return;
    if (t.role === 'terminal.typist') {
      // Shown what "Can type" hands over again, as for any invitation.
      refill(t);
      setStep({ name: 'warn' });
      setBusy(false);
      return;
    }
    await create(t, true);
  };

  // Opened to make a new link (from a list outside this dialog): once the
  // list shows that invitation.
  const renewed = useRef(false);
  useEffect(() => {
    if (renewed.current || request.newLink === undefined || owned.state !== 'ok') return;
    renewed.current = true;
    const s = owned.value.find((x) => x.id === request.newLink && x.state === 'invited');
    if (s !== undefined) void renew(s);
    // renew reads this render's state; it runs once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owned, request.newLink]);

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    if (busy || outdated || blocked) return;
    const e = mode === 'email' ? email.trim() : '';
    if (mode === 'email' && !looksLikeEmail(e)) {
      setEmailError('Enter the email address they sign in to Lem with.');
      return;
    }
    setEmailError(null);
    if (role === 'terminal.typist') {
      setError(null);
      setStep({ name: 'warn' });
    } else void create({ email: e, role, lifetime });
  };

  const confirming = step.name === 'confirm' ? all.find((s) => s.id === step.shareId) : undefined;
  const quoted = `"${plain(label)}"`;
  const title =
    step.name === 'created'
      ? step.share.email !== undefined
        ? `Send this link to ${plain(step.share.email)}`
        : 'Send this invitation link'
      : step.name === 'confirm'
        ? 'Give access?'
        : step.name === 'given'
          ? 'Access given'
          : `Share ${quoted}`;
  // A click beside the dialog does not throw away what was typed, the
  // warning, or a link shown only once.
  const keep =
    step.name === 'warn' ||
    step.name === 'created' ||
    (step.name === 'form' && showForm && email.trim() !== '');

  return (
    <Dialog open onOpenChange={(o) => !o && close()} dismissOnBackdrop={!keep}>
      <DialogHeader>
        <DialogTitle
          ref={heading}
          tabIndex={-1}
          className="truncate focus:outline-none"
          title={title}
          data-autofocus={step.name === 'confirm' || (step.name === 'form' && !showForm) ? true : undefined}
        >
          {title}
        </DialogTitle>
        <DialogDescription className="flex min-w-0 gap-1">
          <span className="min-w-0 truncate">
            Terminal on <Text value={alias} />
          </span>
        </DialogDescription>
      </DialogHeader>
      {step.name === 'confirm' ? (
        owned.state === 'loading' ? (
          <DialogBody className="pb-5">
            <Skeleton className="h-32" />
          </DialogBody>
        ) : confirming === undefined ? (
          <>
            <DialogBody className="pb-5">
              <Alert>This invitation was cancelled, declined or has expired. Nothing was shared.</Alert>
            </DialogBody>
            <DialogFooter>
              <Button variant="outline" onClick={close}>
                Close
              </Button>
            </DialogFooter>
          </>
        ) : (
          <ConfirmPanel
            share={confirming}
            machine={machine}
            signedIn={request.signedIn === true}
            onDone={(s) => setStep({ name: 'given', share: s })}
            onBack={() => setStep({ name: 'form' })}
            onClose={close}
          />
        )
      ) : step.name === 'given' ? (
        <Given share={step.share} close={close} />
      ) : step.name === 'created' ? (
        <Created
          step={step}
          onAnother={() => {
            setEmail('');
            setMode('email');
            setAdding(true);
            setStep({ name: 'form' });
          }}
          close={close}
        />
      ) : (
        <form className="contents" onSubmit={submit} noValidate>
          <DialogBody>
            {step.name === 'warn' ? (
              <TypeWarning
                who={who}
                label={label}
                alias={alias}
                lifetime={lifetime}
                byEmail={target !== ''}
                resumed={draft !== undefined}
              />
            ) : (
              <>
                {mineOpen.length > 0 || owned.state === 'loading' ? (
                  <PeopleList
                    shares={mine}
                    loading={owned.state === 'loading'}
                    onReview={(s) => setStep({ name: 'confirm', shareId: s.id })}
                    onNewLink={(s) => void renew(s)}
                  />
                ) : null}
                {outdated ? (
                  // No form that cannot be sent: what to do instead.
                  <EngineOutdated
                    alias={alias}
                    engineVersion={machine?.engine_version}
                    cfg={cfg}
                    then="share it"
                  />
                ) : showForm ? (
                  <ShareForm
                    ids={ids}
                    mode={mode}
                    setMode={(m) => {
                      setMode(m);
                      setEmailError(null);
                    }}
                    email={email}
                    setEmail={setEmail}
                    emailError={emailError}
                    role={role}
                    pickRole={pickRole}
                    lifetime={lifetime}
                    setLifetime={setLifetime}
                    alias={alias}
                    busy={busy}
                    separated={mineOpen.length > 0}
                    autofocus={adding === null}
                  />
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    className="self-start max-md:h-11"
                    onClick={() => setAdding(true)}
                  >
                    <PlusIcon aria-hidden="true" />
                    Add people
                  </Button>
                )}
              </>
            )}
            {step.name === 'form' && resumed && showForm && (
              <Alert data-testid="share-resumed">You signed in again. Invite them to go on.</Alert>
            )}
            {error !== null && (
              <Alert variant="destructive">
                <p>{error.text}</p>
                {error.settings === true && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="mt-2.5 max-md:h-11"
                    onClick={() => {
                      close();
                      openSharingSettings();
                    }}
                  >
                    See all invitations
                  </Button>
                )}
              </Alert>
            )}
            {step.name === 'form' && <EndedList shares={mine} />}
          </DialogBody>
          <DialogFooter>
            {step.name === 'warn' ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setStep({ name: 'form' })}
                >
                  Back
                </Button>
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => void create({ email: mode === 'email' ? email.trim() : '', role, lifetime })}
                >
                  {busy && (
                    <CircleNotchIcon className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  )}
                  {draft !== undefined ? 'Create invitation' : "Continue and confirm it's you"}
                </Button>
              </>
            ) : (
              <>
                <Button type="button" variant="outline" onClick={close}>
                  Close
                </Button>
                {showForm && !outdated && (
                  <Button
                    type="submit"
                    disabled={busy || outdated || blocked || (mode === 'email' && email.trim() === '')}
                  >
                    {busy ? (
                      <CircleNotchIcon
                        className="animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : mode === 'link' ? (
                      <LinkIcon aria-hidden="true" />
                    ) : (
                      <PaperPlaneTiltIcon aria-hidden="true" />
                    )}
                    {mode === 'link' ? 'Create link' : 'Invite'}
                  </Button>
                )}
              </>
            )}
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}

/** The form's fields: how to invite, who, what access, until when. */
function ShareForm({
  ids,
  mode,
  setMode,
  email,
  setEmail,
  emailError,
  role,
  pickRole,
  lifetime,
  setLifetime,
  alias,
  busy,
  separated,
  autofocus,
}: {
  ids: string;
  mode: Mode;
  setMode: (m: Mode) => void;
  email: string;
  setEmail: (s: string) => void;
  emailError: string | null;
  role: TerminalRole;
  pickRole: (r: TerminalRole) => void;
  lifetime: number;
  setLifetime: (n: number) => void;
  alias: string;
  busy: boolean;
  separated: boolean;
  autofocus: boolean;
}) {
  const emailRef = useRef<HTMLInputElement>(null);
  // Opened by Add people, or switched back to email: the address next.
  const first = useRef(true);
  useEffect(() => {
    if (first.current && autofocus) {
      first.current = false;
      return;
    }
    first.current = false;
    if (mode === 'email') emailRef.current?.focus();
  }, [mode, autofocus]);
  return (
    <div className={cn('flex flex-col gap-4', separated && 'border-t border-border pt-4')}>
      {separated && <h3 className="text-sm font-semibold">Add people</h3>}
      <fieldset className="flex flex-col gap-1.5" disabled={busy}>
        <legend className="sr-only">How to invite</legend>
        <div className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-subtle p-1">
          {(
            [
              ['email', 'Invite by email', EnvelopeSimpleIcon],
              ['link', 'Create a link', LinkIcon],
            ] as const
          ).map(([m, text, Icon]) => (
            <label
              key={m}
              className={cn(
                'flex min-h-9 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 text-sm font-medium transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring max-md:min-h-11',
                mode === m
                  ? 'bg-surface text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <input
                type="radio"
                name={`${ids}-mode`}
                value={m}
                checked={mode === m}
                onChange={() => setMode(m)}
                className="sr-only"
              />
              <Icon className="size-4 shrink-0" aria-hidden="true" />
              {text}
            </label>
          ))}
        </div>
      </fieldset>
      {mode === 'email' ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${ids}-email`}>Email</Label>
          <Input
            ref={emailRef}
            id={`${ids}-email`}
            type="email"
            inputMode="email"
            autoComplete="off"
            spellCheck={false}
            maxLength={254}
            placeholder="name@example.com"
            value={email}
            disabled={busy}
            aria-invalid={emailError !== null}
            aria-describedby={`${ids}-email-hint`}
            data-autofocus={autofocus ? true : undefined}
            onChange={(e) => setEmail(e.target.value)}
          />
          {emailError !== null ? (
            <FieldError id={`${ids}-email-hint`}>{emailError}</FieldError>
          ) : (
            <p id={`${ids}-email-hint`} className="text-xs text-muted-foreground">
              They must sign in to Lem with this address. They get access as soon as they accept.
            </p>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground" data-testid="link-hint">
          Anyone who opens the link can accept it. You check who it was before they get access.
        </p>
      )}
      <fieldset className="flex flex-col gap-2" disabled={busy}>
        <legend className="mb-1.5 text-[13px] font-medium leading-none text-secondary-foreground">
          Access
        </legend>
        {TERMINAL_ROLES.map((r) => (
          <label
            key={r}
            className={cn(
              'flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
              role === r ? 'border-foreground bg-subtle' : 'border-border hover:bg-subtle/60',
            )}
          >
            <input
              type="radio"
              name={`${ids}-role`}
              value={r}
              checked={role === r}
              onChange={() => pickRole(r)}
              className="mt-0.5 size-4 shrink-0 accent-foreground"
              aria-describedby={`${ids}-${r}`}
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium">{ROLE_LABEL[r]}</span>
              <span id={`${ids}-${r}`} className="text-xs text-muted-foreground">
                {roleLine(r, plain(alias))}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${ids}-life`}>Access ends after</Label>
        <Select
          id={`${ids}-life`}
          value={lifetime}
          disabled={busy}
          aria-describedby={`${ids}-life-hint`}
          onChange={(e) => setLifetime(Number(e.target.value))}
        >
          {lifetimes(role).map((s) => (
            <option key={s} value={s}>
              {durationText(s)}
            </option>
          ))}
        </Select>
        <p id={`${ids}-life-hint`} className="text-xs text-muted-foreground">
          {expiryHint(role, mode === 'email')}
        </p>
      </div>
    </div>
  );
}

/** §3.2: what "Can type" hands over, before the invitation exists. */
function TypeWarning({
  who,
  label,
  alias,
  lifetime,
  byEmail,
  resumed,
}: {
  who: string;
  label: string;
  alias: string;
  lifetime: number;
  /** Invited by email: access starts when they accept, with no later
   * confirm, so this is the last word before it. */
  byEmail: boolean;
  resumed: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => ref.current?.focus(), []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="group"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-what ${id}-who ${id}-ends`}
      className="flex flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 focus-visible:outline-none"
    >
      <p id={`${id}-title`} className="flex items-start gap-2 font-semibold">
        <WarningIcon className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden="true" />
        <span className="min-w-0">
          Let <Text value={who} /> type in <Text value={label} />?
        </span>
      </p>
      <p id={`${id}-what`}>
        They&apos;ll be able to run any command as you on <Text value={alias} />, read and change your files,
        and open your other terminals there.
      </p>
      <p id={`${id}-who`}>
        Share this only with someone you would hand your unlocked computer to. Never share it because someone
        contacted you offering help or support.
      </p>
      <p id={`${id}-ends`}>
        {byEmail
          ? `They get access as soon as they accept, and it ends ${durationText(lifetime)} later. You can stop it at any time.`
          : `Access ends ${durationText(lifetime)} after you give it. You can stop it at any time.`}
      </p>
      {resumed && <p className="font-medium">You signed in again. Create the invitation to go on.</p>}
    </div>
  );
}

/** §3.3: the link, once, to copy or hand to the phone's share sheet. */
function Created({
  step,
  onAnother,
  close,
}: {
  step: { share: ShareItem; link: string };
  onAnother: () => void;
  close: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const copy = () => {
    const select = () => field.current?.select();
    if (navigator.clipboard === undefined) {
      select();
      return;
    }
    navigator.clipboard.writeText(step.link).then(() => {
      setCopied(true);
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    }, select);
  };
  // The share sheet, where the browser has one: the link only.
  const canShare = typeof navigator.share === 'function';
  const share = () => {
    navigator.share({ url: step.link }).catch(() => {
      // Dismissed, or refused: the link is still here to copy.
    });
  };
  return (
    <>
      <DialogBody>
        <p className="text-sm" role="status">
          Lem doesn&apos;t send it for you, and you can&apos;t see this link again after you close this. It
          works once, until {dateText(step.share.invite_expires_at)}.
        </p>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            ref={field}
            readOnly
            value={step.link}
            aria-label="Invitation link"
            className="font-mono text-[13px]"
            onFocus={(e) => e.currentTarget.select()}
          />
          <div className="flex gap-2">
            <Button type="button" className="flex-1 max-md:h-11" onClick={copy}>
              {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
              {copied ? 'Copied' : 'Copy link'}
            </Button>
            {canShare && (
              <Button type="button" variant="outline" className="flex-1 max-md:h-11" onClick={share}>
                <ShareNetworkIcon aria-hidden="true" />
                Share…
              </Button>
            )}
          </div>
          <span className="sr-only" role="status">
            {copied ? 'Copied' : ''}
          </span>
        </div>
        <p className="text-sm text-muted-foreground" data-testid="created-next">
          {step.share.email !== undefined
            ? 'Only an account signed in with this address can accept it. They get access as soon as they accept, and you can stop sharing at any time.'
            : "When they accept, you'll see it on Home. You check it's them, then give access."}
        </p>
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onAnother}>
          Invite someone else
        </Button>
        <Button type="button" variant="outline" onClick={close}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
}

/** After Give access: what was given, to whom, until when. */
function Given({ share, close }: { share: ShareItem; close: () => void }) {
  const who = granteeName(share);
  const what = share.role === 'terminal.typist' ? 'can now type in' : 'can now see';
  const until = share.not_after !== undefined ? ` until ${dateText(share.not_after)}` : '';
  return (
    <>
      <DialogBody>
        <Alert variant="success" data-testid="access-given">
          {`${who} ${what} ${terminalName(share)}${until}. They'll find it under Shared with me.`}
        </Alert>
      </DialogBody>
      <DialogFooter>
        <Button type="button" onClick={close}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
}

/** Who has the terminal or is invited to it. */
function PeopleList({
  shares,
  loading,
  onReview,
  onNewLink,
}: {
  shares: ShareItem[];
  loading: boolean;
  onReview: (s: ShareItem) => void;
  onNewLink: (s: ShareItem) => void;
}) {
  const { session } = useLem();
  const open = shares.filter((s) => !isOver(s));
  return (
    <section aria-labelledby="share-people" className="flex flex-col gap-1">
      <h3 id="share-people" className="text-sm font-semibold">
        People and invitations
      </h3>
      <ul aria-label="People and invitations" className="flex flex-col divide-y divide-border">
        <li className="flex items-center gap-2 py-2.5 text-sm">
          <Text value={session.user.name} className="font-medium" />
          <span className="text-muted-foreground">(you)</span>
          <span className="ml-auto text-xs text-muted-foreground">Owner</span>
        </li>
        {open.map((s) => (
          <OwnerShareRow key={s.id} share={s} onReview={onReview} onNewLink={onNewLink} />
        ))}
      </ul>
      {loading && <Skeleton className="h-12" />}
      <p className="mt-1 text-xs text-muted-foreground">
        Everyone in a shared terminal sees who else is connected.
      </p>
    </section>
  );
}

/** What ended lately, under the form. */
function EndedList({ shares }: { shares: ShareItem[] }) {
  const now = Date.now();
  const ended = shares.filter((s) => isOver(s) && now - (s.ended_at ?? s.created_at) < RECENT_MS).slice(0, 5);
  if (ended.length === 0) return null;
  return (
    <section aria-labelledby="share-ended" className="flex flex-col gap-1 border-t border-border pt-4">
      <h3 id="share-ended" className="text-xs font-medium text-muted-foreground">
        Ended recently
      </h3>
      <ul aria-label="Ended recently" className="flex flex-col divide-y divide-border">
        {ended.map((s) => (
          <OwnerShareRow key={s.id} share={s} onReview={() => {}} />
        ))}
      </ul>
    </section>
  );
}
