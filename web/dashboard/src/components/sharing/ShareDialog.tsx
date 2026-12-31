// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert, FieldError, Input, Label, Select, Skeleton } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import type { ShareItem, ShareRole } from '@/api/types';
import { useLem, useLock } from '@/app-context';
import { engineHas, newerEngineNeeded } from '@/lib/engine-features';
import { useInventory } from '@/lib/inventory';
import { nameTooLong } from '@/lib/names';
import { useAppSharing, usePoll, useSharingStore } from '@/lib/share-store';
import { GUEST_LINE, underLock, type Seen } from '@/lock/shares';
import { isPlaceholder } from '@/machine/open-names';
import {
  DEFAULT_LIFETIME,
  durationText,
  expiryHint,
  failText,
  dateText,
  granteeName,
  invitationLink,
  isAppId,
  isOver,
  isPending,
  lifetimes,
  limitKind,
  limitText,
  openSharingSettings,
  plain,
  problemCode,
  resumePath,
  roleFits,
  roleLine,
  ROLE_LABEL,
  saveDraft,
  tabStorage,
  resourceName,
  TERMINAL_ROLES,
  type TerminalRole,
} from '@/lib/sharing';
import { stepUp } from '@/session/step-up';
import type { DialogProps } from '@/components/dialogs/controller';
import { useLive } from '@/components/dialogs/use-live';
import { useOwnedSeen, useReports } from './actions';
import { Text, useStepFocus } from './bits';
import { ConfirmPanel, EngineOutdated, Gone, OwnerShareRow } from './OwnerShares';

const RECENT_MS = 14 * 24 * 3600 * 1000;

// A plausible address; the control plane decides.
const looksLikeEmail = (s: string): boolean => /^[^\s@]+@[^\s@]+$/.test(s);

type Step =
  | { name: 'form' }
  | { name: 'warn' }
  | { name: 'created'; share: ShareItem; link: string }
  | { name: 'confirm'; shareId: string }
  | { name: 'given'; share: ShareItem };

type Mode = 'email' | 'link';

interface Terms {
  email: string;
  role: ShareRole;
  lifetime: number;
  // What the guests see it as.
  name: string;
}

interface Failure {
  text: string;
  settings?: boolean;
}

const openKey = (all: readonly ShareItem[]): string =>
  all
    .filter(isPending)
    .map((s) => s.id)
    .join(',');

export function ShareDialog({ request, close }: DialogProps<'share'>) {
  const { api, cfg } = useLem();
  const inv = useInventory();
  const store = useSharingStore();
  const seen = useOwnedSeen();
  usePoll('owned');
  const live = useLive();
  const { machineId, resourceId, draft } = request;
  const locked = underLock(useLock(), machineId);
  useReports([machineId]);
  const isApp = isAppId(resourceId);
  const appsOn = useAppSharing();
  const firstRole: ShareRole = isApp ? 'app.user' : 'terminal.viewer';
  const [step, setStep] = useState<Step>(
    request.confirm !== undefined
      ? { name: 'confirm', shareId: request.confirm }
      : draft?.role === 'terminal.typist'
        ? { name: 'warn' }
        : { name: 'form' },
  );
  const [resumed, setResumed] = useState(draft !== undefined && draft.role !== 'terminal.typist');
  const [mode, setMode] = useState<Mode>(draft !== undefined && draft.email === '' ? 'link' : 'email');
  const [email, setEmail] = useState(draft?.email ?? '');
  const [role, setRole] = useState<ShareRole>(draft?.role ?? firstRole);
  const [lifetime, setLifetime] = useState<number>(draft?.lifetime ?? DEFAULT_LIFETIME[firstRole]);
  const [typedName, setTypedName] = useState<string | null>(draft?.name ?? null);
  const [adding, setAdding] = useState<boolean | null>(draft !== undefined ? true : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [limited, setLimited] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const ids = useId();
  const heading = useStepFocus<HTMLHeadingElement>(step.name);

  const machine = inv.machine(machineId);
  const list = inv.resources[machineId];
  const resource =
    list?.state === 'ok'
      ? list.value.resources.find(
          (r) => r.ref.kind === (isApp ? 'app' : 'terminal') && r.ref.id === resourceId,
        )
      : undefined;
  const all = useMemo(() => (seen.state === 'ok' ? seen.value.map((x) => x.share) : []), [seen]);
  const word = (s: ShareItem): Seen | undefined =>
    seen.state === 'ok' ? seen.value.find((x) => x.share === s) : undefined;
  const mine = all.filter((s) => s.machine_id === machineId && s.resource === resourceId);
  const mineOpen = mine.filter((s) => !isOver(s));
  const label = resource?.label ?? mine[0]?.resource_label ?? (isApp ? 'App' : 'Terminal');
  const known = resource === undefined ? mine[0]?.resource_label : resource.label;
  const name = typedName ?? (resource !== undefined && isPlaceholder(resource) ? '' : (known ?? ''));
  const alias = machine?.alias ?? mine[0]?.machine_alias ?? 'your machine';
  const port =
    resource !== undefined && 'upstream' in resource ? resource.upstream.port : mine[0]?.upstream?.port;
  const target = mode === 'email' ? email.trim() : '';
  const who = target === '' ? 'the person you send the link to' : target;
  const outdated = newerEngineNeeded(isApp ? 'appSharing' : 'sharing', machine?.engine_version) !== null;
  const unavailable = isApp && !appsOn;
  const showForm = adding ?? (seen.state !== 'ok' || mineOpen.length === 0);
  const blocked = limited !== null && limited === openKey(all);
  const where = { machineId, resourceId };

  const named = name.trim() !== '' && nameTooLong(name) === null;

  const pickRole = (r: TerminalRole) => {
    setRole(r);
    setLifetime(DEFAULT_LIFETIME[r]);
  };

  const refill = (t: Terms) => {
    setMode(t.email === '' ? 'link' : 'email');
    setEmail(t.email);
    setRole(t.role);
    setLifetime(t.lifetime);
    setTypedName(t.name === '' ? null : t.name);
    setAdding(true);
  };

  const create = async (t: Terms, renewed = false) => {
    setBusy(true);
    setError(null);
    setResumed(false);
    try {
      const out = await api.createShare({
        machine_id: machineId,
        resource: resourceId,
        role: t.role,
        lifetime: t.lifetime,
        ...(t.email === '' ? {} : { email: t.email }),
        shared_name: t.name,
      });
      void store?.refresh('owned');
      if (live.current)
        setStep({
          name: 'created',
          share: out.share,
          link: invitationLink(cfg.cpOrigin, out.token, out.share.id),
        });
    } catch (err) {
      if (!live.current) return;
      const before = renewed ? "The old link was cancelled, but a new one couldn't be made. " : '';
      let f: Failure;
      switch (problemCode(err)) {
        case 'reauth_required':
          // The form waits in this tab, never the URL; the sign-in comes back to it.
          saveDraft(tabStorage(), { machineId, resourceId, ...t });
          stepUp(tabStorage(), resumePath(location.pathname, { share: 'resume' }));
          return;
        case 'limit_reached': {
          const kind = limitKind('create', err, all, where);
          f = {
            text: before + limitText('create', all, where, err),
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
          f = {
            text:
              before +
              (isApp && engineHas('appSharing', machine?.engine_version)
                ? `${plain(alias)} needs to reconnect before it can share apps. Try again in a moment.`
                : `${plain(alias)} runs an older Lem Engine that can't share ${isApp ? 'apps' : 'terminals'}.`),
          };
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

  // There is no reissue: the old invitation is cancelled, then one with the same terms is made.
  const renew = async (old: ShareItem) => {
    if (!roleFits(resourceId, old.role)) return;
    const t: Terms = {
      email: old.email ?? '',
      role: old.role,
      lifetime: old.lifetime,
      // Never one that was not in the field: without a name the form is shown.
      name: old.resource_label ?? '',
    };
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
    if (t.role === 'terminal.typist' || t.name === '') {
      refill(t);
      setStep(t.name === '' ? { name: 'form' } : { name: 'warn' });
      setBusy(false);
      return;
    }
    await create(t, true);
  };

  const renewed = useRef(false);
  useEffect(() => {
    if (renewed.current || request.newLink === undefined || seen.state !== 'ok') return;
    renewed.current = true;
    const s = all.find((x) => x.id === request.newLink && x.state === 'invited');
    if (s !== undefined) void renew(s);
    // renew reads this render's state; it runs once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seen, request.newLink]);

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    if (busy || outdated || blocked || unavailable || !named) return;
    const e = mode === 'email' ? email.trim() : '';
    if (mode === 'email' && !looksLikeEmail(e)) {
      setEmailError('Enter the email address they sign in to Lem with.');
      return;
    }
    setEmailError(null);
    if (role === 'terminal.typist') {
      setTypedName(name.trim());
      setError(null);
      setStep({ name: 'warn' });
    } else void create({ email: e, role, lifetime, name: name.trim() });
  };

  const shareId = step.name === 'confirm' ? step.shareId : undefined;
  const found = seen.state === 'ok' ? seen.value.find((x) => x.share.id === shareId) : undefined;
  const confirming = shareId === undefined ? undefined : (found?.waits ?? found?.share);
  // The dialog names one machine and one terminal or app, and access is given to that alone. A share that
  // was ever seen here for another is not offered here again, whatever it says next.
  const elsewhere =
    confirming !== undefined && (confirming.machine_id !== machineId || confirming.resource !== resourceId);
  const [strays, setStrays] = useState<ReadonlySet<string>>(new Set());
  if (elsewhere && shareId !== undefined && !strays.has(shareId)) setStrays(new Set(strays).add(shareId));
  const moved = elsewhere || (shareId !== undefined && strays.has(shareId));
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
  // A click beside the dialog does not throw away what was typed, the warning, or a link shown only
  // once.
  const keep =
    step.name === 'warn' ||
    step.name === 'created' ||
    (step.name === 'form' && showForm && email.trim() !== '');

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && close()}
      dismissOnBackdrop={!keep}
      className={step.name === 'confirm' ? '[@media(max-height:480px)]:overflow-y-auto' : undefined}
    >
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
            {isApp ? 'App' : 'Terminal'} on <Text value={alias} />
          </span>
        </DialogDescription>
      </DialogHeader>
      {step.name === 'confirm' ? (
        seen.state === 'loading' ? (
          <DialogBody className="pb-5">
            <Skeleton className="h-32" />
          </DialogBody>
        ) : confirming === undefined || moved ? (
          <>
            <DialogBody className="pb-5">
              <Alert>
                {moved ? (
                  'This invitation is not for what you opened. Nothing was given here. Close this, then review it from your sharing list.'
                ) : (
                  <Gone machineId={machineId} shareId={shareId ?? ''} />
                )}
              </Alert>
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
          locked={locked}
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
                byEmail={target !== '' && !locked}
                resumed={draft !== undefined}
              />
            ) : (
              <>
                {mineOpen.length > 0 || seen.state === 'loading' ? (
                  <PeopleList
                    shares={mine}
                    isApp={isApp}
                    alias={alias}
                    port={port}
                    loading={seen.state === 'loading'}
                    word={word}
                    onReview={(s) => setStep({ name: 'confirm', shareId: s.id })}
                    onNewLink={(s) => void renew(s)}
                  />
                ) : null}
                {unavailable ? (
                  <Alert data-testid="apps-unavailable">
                    Sharing apps isn&apos;t available on this Lem service.
                  </Alert>
                ) : outdated ? (
                  <EngineOutdated
                    alias={alias}
                    engineVersion={machine?.engine_version}
                    cfg={cfg}
                    then="share it"
                    apps={isApp}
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
                    name={name}
                    setName={setTypedName}
                    role={role}
                    pickRole={pickRole}
                    lifetime={lifetime}
                    setLifetime={setLifetime}
                    alias={alias}
                    app={isApp ? { label, port } : null}
                    locked={locked}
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
                  onClick={() =>
                    void create({
                      email: mode === 'email' ? email.trim() : '',
                      role,
                      lifetime,
                      name: name.trim(),
                    })
                  }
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
                {showForm && !outdated && !unavailable && (
                  <Button
                    type="submit"
                    disabled={
                      busy || outdated || blocked || !named || (mode === 'email' && email.trim() === '')
                    }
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

function ShareForm({
  ids,
  mode,
  setMode,
  email,
  setEmail,
  emailError,
  name,
  setName,
  role,
  pickRole,
  lifetime,
  setLifetime,
  alias,
  app,
  locked,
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
  name: string;
  setName: (s: string) => void;
  role: ShareRole;
  pickRole: (r: TerminalRole) => void;
  lifetime: number;
  setLifetime: (n: number) => void;
  alias: string;
  app: { label: string; port: number | undefined } | null;
  locked: boolean;
  busy: boolean;
  separated: boolean;
  autofocus: boolean;
}) {
  const emailRef = useRef<HTMLInputElement>(null);
  const first = useRef(true);
  const tooLong = nameTooLong(name);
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
              They must sign in to Lem with this address.{' '}
              {locked ? 'You give access after they accept.' : 'They get access as soon as they accept.'}
            </p>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground" data-testid="link-hint">
          Anyone who opens the link can accept it. You check who it was before they get access.
        </p>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${ids}-name`}>Name they see</Label>
        <Input
          id={`${ids}-name`}
          autoComplete="off"
          maxLength={64}
          value={name}
          disabled={busy}
          aria-invalid={tooLong !== null}
          aria-describedby={tooLong === null ? undefined : `${ids}-name-error`}
          onChange={(e) => setName(e.target.value)}
        />
        {tooLong !== null && <FieldError id={`${ids}-name-error`}>{tooLong}</FieldError>}
      </div>
      {app !== null ? (
        <div className="flex flex-col gap-2" role="group" aria-labelledby={`${ids}-access`}>
          <p
            id={`${ids}-access`}
            className="mb-1.5 text-[13px] font-medium leading-none text-secondary-foreground"
          >
            Access
          </p>
          <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-subtle p-3">
            <span className="text-sm font-medium">{ROLE_LABEL['app.user']}</span>
            <span className="text-xs text-muted-foreground">{roleLine('app.user', plain(alias))}</span>
          </div>
        </div>
      ) : (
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
      )}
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
          {expiryHint(role, mode === 'email', locked)}
        </p>
      </div>
      {app !== null && <AppShareNotice label={app.label} alias={alias} port={app.port} />}
    </div>
  );
}

export function AppShareNotice({
  label,
  alias,
  port,
}: {
  label: string;
  alias: string;
  port: number | undefined;
}) {
  const id = useId();
  const where = port === undefined ? 'this app' : `port ${port}`;
  return (
    <div
      role="group"
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950"
      data-testid="app-share-notice"
    >
      <p id={`${id}-title`} className="flex items-start gap-2">
        <WarningIcon className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden="true" />
        <span className="min-w-0">
          People you share <Text value={label} className="font-semibold" /> with can use it as you can from{' '}
          <Text value={alias} className="font-semibold" />. The app sees their visits as yours, from{' '}
          <Text value={alias} /> itself, and Lem can&apos;t limit what they do inside it:
        </span>
      </p>
      <ul className="ml-6 flex list-disc flex-col gap-1">
        <li>
          if it has no sign-in of its own, or trusts visits from its own machine (many dev servers, notebooks
          and admin panels do), they get full use of it;
        </li>
        <li>
          some apps let visitors run commands or read files on <Text value={alias} />;
        </li>
        <li>everyone you share it with uses the same app and can see what it shows.</li>
      </ul>
      <p className="font-medium">Never share it because someone contacted you offering help or support.</p>
      <p data-testid="app-share-pause">
        If what serves {where} changes, their access pauses until you let it continue. Lem can&apos;t check
        this for an app run by another user or in a container.
      </p>
    </div>
  );
}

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

function Created({
  step,
  locked,
  onAnother,
  close,
}: {
  step: { share: ShareItem; link: string };
  locked: boolean;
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
            className="font-mono md:text-[13px]"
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
            ? `Only an account signed in with this address can accept it. ${locked ? 'You give access after they accept' : 'They get access as soon as they accept'}, and you can stop sharing at any time.`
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

function Given({ share, close }: { share: ShareItem; close: () => void }) {
  const who = granteeName(share);
  const what =
    share.role === 'terminal.typist'
      ? 'can now type in'
      : share.role === 'app.user'
        ? 'can now use'
        : 'can now see';
  const until = share.not_after !== undefined ? ` until ${dateText(share.not_after)}` : '';
  return (
    <>
      <DialogBody>
        <Alert variant="success" data-testid="access-given">
          {`${who} ${what} ${resourceName(share)}${until}. They'll find it under Shared with me.`}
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

function PeopleList({
  shares,
  isApp,
  alias,
  port,
  loading,
  word,
  onReview,
  onNewLink,
}: {
  shares: ShareItem[];
  isApp: boolean;
  alias: string;
  port: number | undefined;
  loading: boolean;
  word: (s: ShareItem) => Seen | undefined;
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
          <OwnerShareRow
            key={s.id}
            share={s}
            alias={alias}
            port={port}
            on={word(s)?.on}
            waits={word(s)?.waits}
            onReview={onReview}
            onNewLink={onNewLink}
          />
        ))}
      </ul>
      {loading && <Skeleton className="h-12" />}
      {open.some((s) => word(s)?.on === 'ended') && (
        <p className="mt-1 text-xs text-muted-foreground">{GUEST_LINE}</p>
      )}
      <p className="mt-1 text-xs text-muted-foreground">
        {isApp
          ? 'Everyone using a shared app sees who else is connected.'
          : 'Everyone in a shared terminal sees who else is connected.'}
      </p>
    </section>
  );
}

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
