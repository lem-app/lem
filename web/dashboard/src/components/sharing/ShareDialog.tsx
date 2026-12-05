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
 * Share a terminal (docs/design/sharing.md §3.1-§3.3): invite someone by
 * email, or make a link; "Can view" or "Can type", each in one plain line;
 * how long access lasts. "Can type" first says what it hands over (§3.2)
 * and needs a recent sign-in: the form is kept in this tab (never the URL)
 * across it, and comes back filled in. The link is shown once, to copy; the
 * owner sends it. Below: who has the terminal or is invited to it, with
 * what can be done with each, and the confirmation of one who accepted.
 */

import {
  CheckIcon,
  CircleNotchIcon,
  CopyIcon,
  LinkIcon,
  PaperPlaneTiltIcon,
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
import { useInventory } from '@/lib/inventory';
import { usePoll, useSharing, useSharingStore } from '@/lib/share-store';
import {
  DEFAULT_LIFETIME,
  durationText,
  failText,
  dateText,
  invitationLink,
  leavePage,
  isOver,
  lifetimes,
  limitText,
  plain,
  problemCode,
  resumePath,
  roleLine,
  ROLE_LABEL,
  saveDraft,
  tabStorage,
  TERMINAL_ROLES,
  type TerminalRole,
} from '@/lib/sharing';
import { cn } from '@/lib/utils';
import type { DialogProps } from '@/components/dialogs/controller';
import { useLive } from '@/components/dialogs/use-live';
import { Text } from './bits';
import { ConfirmPanel, OwnerShareRow } from './OwnerShares';

/** How long a share that ended stays in the dialog's list. */
const RECENT_MS = 14 * 24 * 3600 * 1000;

/** A plausible address; the control plane decides. */
const looksLikeEmail = (s: string): boolean => /^[^\s@]+@[^\s@]+$/.test(s);

type Step =
  | { name: 'form' }
  | { name: 'warn' }
  | { name: 'created'; share: ShareItem; link: string }
  | { name: 'confirm'; shareId: string };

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
      : draft !== undefined
        ? { name: 'warn' }
        : { name: 'form' },
  );
  const [email, setEmail] = useState(draft?.email ?? '');
  const [role, setRole] = useState<TerminalRole>(draft?.role ?? 'terminal.viewer');
  const [lifetime, setLifetime] = useState<number>(draft?.lifetime ?? DEFAULT_LIFETIME['terminal.viewer']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const ids = useId();

  const machine = inv.machine(machineId);
  const list = inv.resources[machineId];
  const terminal =
    list?.state === 'ok'
      ? list.value.resources.find((r) => r.ref.kind === 'terminal' && r.ref.id === terminalId)
      : undefined;
  const all = owned.state === 'ok' ? owned.value : [];
  const mine = all.filter((s) => s.machine_id === machineId && s.resource === terminalId);
  const label = terminal?.label ?? mine[0]?.resource_label ?? 'Terminal';
  const alias = machine?.alias ?? mine[0]?.machine_alias ?? 'your machine';
  const who = email.trim() === '' ? 'the person you send the link to' : email.trim();

  const pickRole = (r: TerminalRole) => {
    setRole(r);
    setLifetime(DEFAULT_LIFETIME[r]);
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    const e = email.trim();
    try {
      const out = await api.createShare({
        machine_id: machineId,
        resource: terminalId,
        role,
        lifetime,
        ...(e === '' ? {} : { email: e }),
      });
      void store?.refresh('owned');
      if (live.current)
        setStep({ name: 'created', share: out.share, link: invitationLink(cfg.cpOrigin, out.token) });
    } catch (err) {
      if (!live.current) return;
      switch (problemCode(err)) {
        case 'reauth_required':
          // The form waits in this tab; the sign-in comes back to it.
          saveDraft(tabStorage(), { machineId, terminalId, email: e, role, lifetime });
          leavePage.to(stepUpUrl(resumePath(location.pathname, { share: 'resume' })));
          return;
        case 'limit_reached':
          setError(limitText('create', all, { machineId, terminalId }));
          break;
        case 'not_found':
          setError(
            `${plain(label)} is no longer on ${plain(alias)}, or ${plain(alias)} has not reported it yet.`,
          );
          break;
        case 'bad_request':
          setError(e === '' ? failText(err) : 'Check the email address, then try again.');
          break;
        default:
          setError(failText(err));
      }
      setStep({ name: 'form' });
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    const e = email.trim();
    if (e !== '' && !looksLikeEmail(e)) {
      setEmailError('Enter an email address, or leave it empty to make a link.');
      return;
    }
    setEmailError(null);
    if (role === 'terminal.typist') {
      setError(null);
      setStep({ name: 'warn' });
    } else void create();
  };

  const confirming = step.name === 'confirm' ? all.find((s) => s.id === step.shareId) : undefined;
  const title =
    step.name === 'created'
      ? 'Invitation ready'
      : step.name === 'confirm'
        ? 'Give access?'
        : `Share ${plain(label)}`;

  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle className="truncate" title={title}>
          {title}
        </DialogTitle>
        <DialogDescription className="flex min-w-0 gap-1">
          <span className="min-w-0 truncate">
            Terminal on <Text value={alias} />
          </span>
        </DialogDescription>
      </DialogHeader>
      {step.name === 'confirm' ? (
        <DialogBody className="pb-5">
          {owned.state === 'loading' ? (
            <Skeleton className="h-32" />
          ) : confirming === undefined ? (
            <Alert>This share is no longer listed.</Alert>
          ) : (
            <ConfirmPanel
              share={confirming}
              machine={machine}
              onDone={() => setStep({ name: 'form' })}
              onBack={() => setStep({ name: 'form' })}
            />
          )}
        </DialogBody>
      ) : step.name === 'created' ? (
        <Created step={step} onAnother={() => setStep({ name: 'form' })} close={close} />
      ) : (
        <form className="contents" onSubmit={submit} noValidate>
          <DialogBody>
            {step.name === 'warn' ? (
              <TypeWarning
                who={who}
                label={label}
                alias={alias}
                lifetime={lifetime}
                resumed={draft !== undefined}
              />
            ) : (
              <>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${ids}-email`}>Email</Label>
                  <Input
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
                    data-autofocus
                    onChange={(e) => setEmail(e.target.value)}
                  />
                  {emailError !== null ? (
                    <FieldError id={`${ids}-email-hint`}>{emailError}</FieldError>
                  ) : (
                    <p id={`${ids}-email-hint`} className="text-xs text-muted-foreground">
                      Only an account with this verified address can accept. Leave it empty to make a link
                      anyone can accept.
                    </p>
                  )}
                </div>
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
                    Counted from when you give access. You can stop it at any time. The invitation itself
                    works for 7 days.
                  </p>
                </div>
              </>
            )}
            {error !== null && <Alert variant="destructive">{error}</Alert>}
            {step.name === 'form' && (
              <PeopleList
                shares={mine}
                loading={owned.state === 'loading'}
                onReview={(s) => setStep({ name: 'confirm', shareId: s.id })}
              />
            )}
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
                <Button type="button" disabled={busy} onClick={() => void create()}>
                  {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
                  {draft !== undefined ? 'Create invitation' : "Continue and confirm it's you"}
                </Button>
              </>
            ) : (
              <>
                <Button type="button" variant="outline" onClick={close}>
                  Done
                </Button>
                <Button type="submit" disabled={busy}>
                  {busy ? (
                    <CircleNotchIcon className="animate-spin" aria-hidden="true" />
                  ) : email.trim() === '' ? (
                    <LinkIcon aria-hidden="true" />
                  ) : (
                    <PaperPlaneTiltIcon aria-hidden="true" />
                  )}
                  {email.trim() === '' ? 'Create link' : 'Invite'}
                </Button>
              </>
            )}
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}

/** §3.2: what "Can type" hands over, before the invitation exists. */
function TypeWarning({
  who,
  label,
  alias,
  lifetime,
  resumed,
}: {
  who: string;
  label: string;
  alias: string;
  lifetime: number;
  resumed: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="group"
      aria-labelledby="type-warning-title"
      className="flex flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 focus-visible:outline-none"
    >
      <p id="type-warning-title" className="flex items-start gap-2 font-semibold">
        <WarningIcon className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden="true" />
        <span className="min-w-0">
          Let <Text value={who} /> type in <Text value={label} />?
        </span>
      </p>
      <p>
        They will be able to run any command as you on <Text value={alias} />, read and change your files
        there, and open your other terminals on it.
      </p>
      <p>
        Share this only with someone you would hand your unlocked computer to. Never share it because someone
        contacted you offering help or support.
      </p>
      <p>Access ends {durationText(lifetime)} after you give it. You can stop it at any time.</p>
      {resumed && <p className="font-medium">You signed in again. Create the invitation to go on.</p>}
    </div>
  );
}

/** §3.3: the link, once, to copy. */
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
  const bound = step.share.email;
  return (
    <>
      <DialogBody>
        <p className="text-sm">
          Send this link yourself. It works once, until {dateText(step.share.invite_expires_at)}.
        </p>
        <div className="flex items-center gap-2">
          <Input
            ref={field}
            readOnly
            value={step.link}
            aria-label="Invitation link"
            className="font-mono text-[13px]"
            onFocus={(e) => e.currentTarget.select()}
          />
          <Button type="button" variant="outline" onClick={copy} data-autofocus>
            {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
            {copied ? 'Copied' : 'Copy'}
          </Button>
        </div>
        <p className="text-sm text-muted-foreground">
          {bound !== undefined ? (
            <>
              If <Text value={bound} /> signs in to Lem with that address, they also find it under Shared with
              me.
            </>
          ) : (
            'Anyone who opens the link can accept it.'
          )}{' '}
          Nothing is shared until you confirm who accepted.
        </p>
        <p className="text-xs text-muted-foreground">The link is shown only now.</p>
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onAnother}>
          Share with someone else
        </Button>
        <Button type="button" onClick={close}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
}

/** Who has the terminal or is invited to it, then what ended lately. */
function PeopleList({
  shares,
  loading,
  onReview,
}: {
  shares: ShareItem[];
  loading: boolean;
  onReview: (s: ShareItem) => void;
}) {
  const { session } = useLem();
  const now = Date.now();
  const open = shares.filter((s) => !isOver(s));
  const ended = shares.filter((s) => isOver(s) && now - (s.ended_at ?? s.created_at) < RECENT_MS).slice(0, 5);
  return (
    <section aria-labelledby="share-people" className="flex flex-col gap-1 border-t border-border pt-4">
      <h3 id="share-people" className="text-sm font-semibold">
        People with access
      </h3>
      <ul aria-label="People with access" className="flex flex-col divide-y divide-border">
        <li className="flex items-center gap-2 py-2.5 text-sm">
          <Text value={session.user.name} className="font-medium" />
          <span className="text-muted-foreground">(you)</span>
          <span className="ml-auto text-xs text-muted-foreground">Owner</span>
        </li>
        {open.map((s) => (
          <OwnerShareRow key={s.id} share={s} onReview={onReview} />
        ))}
      </ul>
      {loading && <Skeleton className="h-12" />}
      {ended.length > 0 && (
        <>
          <h3 className="mt-3 text-xs font-medium text-muted-foreground">Ended recently</h3>
          <ul aria-label="Ended recently" className="flex flex-col divide-y divide-border">
            {ended.map((s) => (
              <OwnerShareRow key={s.id} share={s} onReview={onReview} />
            ))}
          </ul>
        </>
      )}
      <p className="mt-2 text-xs text-muted-foreground">
        Terminals can be shared only with people who use Lem. Everyone in a shared terminal sees who else is
        connected.
      </p>
    </section>
  );
}
