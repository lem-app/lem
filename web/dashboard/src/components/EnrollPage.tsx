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
 * Enrollment approval (ADR-0002 §6, §11): enter the code the machine shows,
 * see what it is (hints, the key fingerprint, the network it started from)
 * and what approving grants, then approve with a recent sign-in (step-up:
 * the CP says whether the sign-in is fresh enough, else /auth/step-up). The replaced machine,
 * if any, is chosen here from the list, never taken from the URL. The code
 * is never kept: after a step-up it is typed again.
 *
 * The page starts with the command that installs Lem, shown before any
 * step-up, since a code comes only after it has run. After the approval it
 * waits for the machine to join (the person types yes there) by polling the
 * machine list. Once it has joined: what next, a terminal or an app on it.
 */

import {
  AppWindowIcon,
  CheckCircleIcon,
  CheckIcon,
  CircleNotchIcon,
  FingerprintIcon,
  KeyIcon,
  ShieldCheckIcon,
  ShieldWarningIcon,
  TerminalWindowIcon,
  UserIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useLem, useLoad } from '@/app-context';
import { normaliseUserCode, ProblemError, stepUpUrl, type Api } from '@/api/client';
import type { EnrollmentLookupResponse, MachineSummary } from '@/api/types';
import { WireError } from '@/api/wire';
import { CommandBox, Eyebrow, MacNote } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { Alert, Card, CardContent, FieldError, Input, Label, Select } from '@/components/ui/card';
import { useInventory } from '@/lib/inventory';
import { machineNameTaken, machineNames, nameTooLong } from '@/lib/names';
import { navigate } from '@/lib/router';
import { cn } from '@/lib/utils';

type Phase =
  | { name: 'code' }
  | { name: 'review'; code: string; found: EnrollmentLookupResponse }
  | { name: 'done'; alias: string; joining: Joining };

/** What the approval should bring online: a new machine, or the replaced
 * machine with a newer key. `before` is the list at the time of approving. */
export type Joining =
  | { kind: 'new'; alias: string; before: MachineSummary[] }
  | { kind: 'replaces'; machineId: string; keyVersion: number };

/** The machine the approval brought online, if it is there yet. A new
 * machine is an id that was not listed before, by the approved name, or the
 * only new one. A replacement keeps its id and gets a newer key. */
export function joinedMachine(j: Joining, now: MachineSummary[]): MachineSummary | undefined {
  if (j.kind === 'replaces') {
    const m = now.find((x) => x.machine_id === j.machineId);
    return m !== undefined && m.status === 'active' && m.online && m.key_version > j.keyVersion
      ? m
      : undefined;
  }
  const known = new Set(j.before.map((x) => x.machine_id));
  const fresh = now.filter((x) => !known.has(x.machine_id) && x.status === 'active');
  const m = fresh.find((x) => x.alias === j.alias) ?? (fresh.length === 1 ? fresh[0] : undefined);
  return m?.online === true ? m : undefined;
}

/** After "You already have a machine named X.": what to do instead. */
const PICK_ANOTHER = 'Name it something else, or choose the machine it replaces.';

/** How often, and how many times, the done step asks for the machine list. */
export const JOIN_POLL_MS = 2_000;
export const JOIN_POLLS = 150; // 5 minutes

type JoinState = { name: 'waiting' } | { name: 'connected'; machine: MachineSummary } | { name: 'timeout' };

/** Polls the machine list until the approved machine is online, the polls
 * run out, or the page goes away. */
function useJoining(api: Api, joining: Joining | null): JoinState {
  const [state, setState] = useState<JoinState>({ name: 'waiting' });
  useEffect(() => {
    // The page reaches the done step once, and never leaves it.
    if (joining === null) return;
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let left = JOIN_POLLS;
    const tick = async () => {
      left -= 1;
      try {
        const m = joinedMachine(joining, (await api.machines({ signal: ctl.signal })).machines);
        if (ctl.signal.aborted) return;
        if (m !== undefined) {
          setState({ name: 'connected', machine: m });
          return;
        }
      } catch {
        // A failed poll is retried with the next one.
      }
      if (ctl.signal.aborted) return;
      if (left <= 0) setState({ name: 'timeout' });
      else timer = setTimeout(() => void tick(), JOIN_POLL_MS);
    };
    timer = setTimeout(() => void tick(), JOIN_POLL_MS);
    return () => {
      ctl.abort();
      clearTimeout(timer);
    };
  }, [api, joining]);
  return state;
}

export function EnrollPage() {
  const { api, cfg, session } = useLem();
  const [machines] = useLoad(() => api.machines(), 'machines');
  const [phase, setPhase] = useState<Phase>({ name: 'code' });
  const [code, setCode] = useState('');
  const [alias, setAlias] = useState('');
  const [replaces, setReplaces] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(!session.step_up_fresh);
  const [busy, setBusy] = useState(false);

  const fail = (e: unknown) => {
    if (e instanceof ProblemError && e.problem.code === 'reauth_required') {
      setStepUp(true);
      setPhase({ name: 'code' });
      setError('Confirm it is you before approving.');
    } else if (e instanceof ProblemError && e.problem.code === 'alias_taken')
      setError(`You already have a machine named ${alias.trim()}. ${PICK_ANOTHER}`);
    else if (e instanceof ProblemError) setError(e.problem.title);
    else if (e instanceof WireError) setError('That value is not allowed.');
    else setError(e instanceof Error ? e.message : 'Failed.');
  };

  const lookup = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const c = normaliseUserCode(code);
    if (c === null) {
      setError('A code is 8 letters, such as BCDF-GHJK.');
      return;
    }
    setBusy(true);
    try {
      const found = await api.lookupEnrollment(c);
      setAlias(found.hints.hostname ?? '');
      setPhase({ name: 'review', code: c, found });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const approve = async () => {
    if (phase.name !== 'review') return;
    setError(null);
    setBusy(true);
    try {
      // The list as it was before approving, to tell the new machine from it.
      const before =
        machines.state === 'ok'
          ? machines.value.machines
          : await api.machines().then(
              (r) => r.machines,
              () => [],
            );
      await api.approveEnrollment({
        user_code: phase.code,
        enrollment_id: phase.found.enrollment_id,
        tenant_id: session.tenant.id,
        // A new machine is named here; a replacement keeps the name of the
        // machine it replaces (ADR-0002 §11), and the contract takes one or
        // the other, never both.
        ...(replaces === '' ? { alias: alias.trim() } : { replaces_machine_id: replaces }),
      });
      const old = before.find((m) => m.machine_id === replaces);
      setPhase({
        name: 'done',
        alias: replaces === '' ? alias.trim() : (old?.alias ?? ''),
        joining:
          replaces === ''
            ? { kind: 'new', alias: alias.trim(), before }
            : { kind: 'replaces', machineId: replaces, keyVersion: old?.key_version ?? 0 },
      });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const join = useJoining(api, phase.name === 'done' ? phase.joining : null);
  const step =
    phase.name === 'done' ? (join.name === 'connected' ? 3 : 2) : phase.name === 'review' && !stepUp ? 1 : 0;
  const replacedAlias =
    machines.state === 'ok'
      ? (machines.value.machines.find((m) => m.machine_id === replaces)?.alias ?? '')
      : '';
  // A new machine takes no name another of the user's machines has (the
  // control plane answers alias_taken): said here first. Nor one over the
  // wire's 64 bytes, which the field's maxLength (UTF-16 units) lets by.
  const taken =
    replaces === '' && machines.state === 'ok'
      ? machineNameTaken(alias, machineNames(machines.value.machines, ''))
      : null;
  const aliasError =
    replaces !== '' ? null : (nameTooLong(alias) ?? (taken === null ? null : `${taken} ${PICK_ANOTHER}`));

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-6">
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Connect a machine</h1>
          <p className="text-sm text-muted-foreground">
            Run Lem on the new machine, then approve it here so you can reach it from this browser.
          </p>
        </div>
        <Steps current={step} />
      </div>
      <Card>
        <CardContent className="flex flex-col gap-5 p-5 md:p-7">
          {error !== null && <Alert variant="destructive">{error}</Alert>}
          {phase.name === 'code' && <RunLem command={cfg.installCommand} />}
          {stepUp && phase.name !== 'done' && (
            <div className="flex flex-col items-start gap-3">
              <span
                aria-hidden="true"
                className="grid size-10 place-items-center rounded-full bg-highlight/30 text-foreground"
              >
                <KeyIcon className="size-5" weight="regular" />
              </span>
              <div className="flex flex-col gap-1">
                <p className="font-medium">Approving a machine needs a recent sign-in.</p>
                <p className="text-sm text-muted-foreground">
                  Sign in again with your provider, and you come straight back here to type the code.
                </p>
              </div>
              <Button asChild>
                <a href={stepUpUrl('/enroll')}>Confirm it is you</a>
              </Button>
            </div>
          )}
          {phase.name === 'code' && !stepUp && (
            <form className="flex flex-col gap-5" onSubmit={(e) => void lookup(e)}>
              <div className="flex flex-col gap-2">
                <Label htmlFor="user-code">Code</Label>
                <Input
                  id="user-code"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  placeholder="XXXX-XXXX"
                  value={code}
                  maxLength={12}
                  className="h-14 text-center font-mono text-2xl uppercase tracking-[0.2em] placeholder:tracking-[0.2em] placeholder:text-muted-foreground/40"
                  onChange={(e) => setCode(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  The 8-letter code the machine shows, after{' '}
                  <span className="whitespace-nowrap">&ldquo;and type this code&rdquo;</span>.
                </p>
              </div>
              <Alert variant="warning" icon={ShieldWarningIcon}>
                Type a code only if a machine in front of you is showing it (the Lem installer, or{' '}
                <code className="whitespace-nowrap font-mono text-[13px]">lem enroll</code>). Never type a
                code someone sent you.
              </Alert>
              <Button type="submit" size="lg" disabled={busy}>
                {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
                {busy ? 'Looking up…' : 'Continue'}
              </Button>
            </form>
          )}
          {phase.name === 'review' && !stepUp && (
            <div className="flex flex-col gap-5">
              <div className="flex flex-col gap-3">
                <Eyebrow>The machine asking to join</Eyebrow>
                <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
                  <dt className="text-muted-foreground">Machine name</dt>
                  <dd className="font-medium">{phase.found.hints.hostname ?? 'not given'}</dd>
                  <dt className="text-muted-foreground">System</dt>
                  <dd>
                    {[phase.found.hints.os, phase.found.hints.engine_version].filter(Boolean).join(', ') ||
                      'not given'}
                  </dd>
                  <dt className="text-muted-foreground">Started from</dt>
                  <dd className="font-mono text-[13px]">{phase.found.start_network}</dd>
                </dl>
              </div>
              <div className="flex flex-col gap-2 rounded-lg border-2 border-foreground/80 bg-subtle p-4">
                <p className="flex items-center gap-2 text-sm font-medium">
                  <FingerprintIcon className="size-4 text-brand" aria-hidden="true" />
                  Key fingerprint
                </p>
                <code
                  data-testid="key-fingerprint"
                  className="break-all font-mono text-lg font-medium tracking-wide md:text-xl"
                >
                  {phase.found.key_fingerprint}
                </code>
                <p className="text-sm text-secondary-foreground">
                  Check that the fingerprint matches the one the machine shows.
                </p>
              </div>
              <div className="flex flex-col gap-2 text-sm">
                <p className="font-medium">Approving adds this machine to your account:</p>
                <ul className="flex flex-col gap-1.5 text-secondary-foreground">
                  <Point>
                    you will be able to open terminals and apps on it, which run as the user that started Lem
                    Engine.
                  </Point>
                  <Point>The machine gets no access to your account or your other machines.</Point>
                  <Point>
                    The machine then asks for a final <code className="font-mono">yes</code> before it joins.
                  </Point>
                </ul>
              </div>
              <div className="flex items-start gap-3 rounded-lg border border-border bg-surface p-3.5">
                <UserIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <p className="text-sm" data-testid="approver">
                  Approving as {session.user.name}
                  {session.user.email !== undefined ? ` (${session.user.email})` : ''}, into{' '}
                  {session.tenant.name}.
                </p>
              </div>
              {session.user.email === undefined && (
                <Alert variant="warning">
                  No email on this account. The machine will show your name and sign-in provider instead, so
                  check those before you answer yes there.
                </Alert>
              )}
              <div className="grid gap-4 border-t border-border pt-5 sm:grid-cols-2">
                {replaces === '' ? (
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="alias">Name it</Label>
                    <Input
                      id="alias"
                      value={alias}
                      maxLength={64}
                      aria-invalid={aliasError !== null}
                      aria-describedby={aliasError !== null ? 'alias-error' : undefined}
                      onChange={(e) => setAlias(e.target.value)}
                    />
                    {aliasError !== null && <FieldError id="alias-error">{aliasError}</FieldError>}
                  </div>
                ) : (
                  <p className="self-end text-sm" data-testid="keeps-name">
                    It keeps the name {replacedAlias}, and that machine&apos;s old key stops working.
                  </p>
                )}
                {machines.state === 'ok' && machines.value.machines.length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="replaces">This replaces (optional)</Label>
                    <Select id="replaces" value={replaces} onChange={(e) => setReplaces(e.target.value)}>
                      <option value="">No machine: it is new</option>
                      {machines.value.machines.map((m) => (
                        <option key={m.machine_id} value={m.machine_id}>
                          {m.alias}
                        </option>
                      ))}
                    </Select>
                  </div>
                )}
              </div>
              <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button variant="outline" onClick={() => setPhase({ name: 'code' })}>
                  Cancel
                </Button>
                <Button
                  onClick={() => void approve()}
                  disabled={busy || (replaces === '' && (alias.trim() === '' || aliasError !== null))}
                >
                  {busy ? (
                    <CircleNotchIcon className="animate-spin" aria-hidden="true" />
                  ) : (
                    <ShieldCheckIcon aria-hidden="true" />
                  )}
                  {busy ? 'Approving…' : 'Approve'}
                </Button>
              </div>
            </div>
          )}
          {phase.name === 'done' && <Done alias={phase.alias} join={join} />}
        </CardContent>
      </Card>
    </div>
  );
}

/** The first step: the command to run on the new machine, if the CP gave one. */
function RunLem({ command }: { command: string | null }) {
  const lemEnroll = <code className="whitespace-nowrap font-mono text-[13px]">lem enroll</code>;
  return (
    <div className="flex flex-col gap-2 border-b border-border pb-5" data-testid="run-lem">
      {command !== null ? (
        <>
          <p className="text-sm font-medium">On the new machine, run this in a terminal</p>
          <CommandBox command={command} />
          <MacNote />
          <p className="text-xs text-muted-foreground">
            It shows a code and a link to this page. A machine that already has Lem installed can run{' '}
            {lemEnroll} instead.
          </p>
        </>
      ) : (
        <p className="text-sm">
          On a machine that already has Lem installed, run {lemEnroll} in a terminal. It shows a code and a
          link to this page.
        </p>
      )}
    </div>
  );
}

/** After the approval: the last step on the machine, then the machine and
 * what to do on it. */
function Done({ alias, join }: { alias: string; join: JoinState }) {
  const name = alias === '' ? 'the machine' : alias;
  return (
    <div className="flex flex-col items-center gap-4 py-2 text-center">
      <span
        aria-hidden="true"
        className="grid size-12 place-items-center rounded-full bg-green-50 text-green-700"
      >
        <CheckCircleIcon className="size-6" weight="regular" />
      </span>
      {join.name === 'waiting' && (
        <div className="flex flex-col gap-1">
          <p className="text-lg font-semibold">Approved</p>
          <p role="status" className="text-sm font-medium">
            Last step: type yes in the machine&apos;s terminal.
          </p>
          <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
            <CircleNotchIcon className="size-3.5 animate-spin" aria-hidden="true" />
            Waiting for {name} to join…
          </p>
        </div>
      )}
      {join.name === 'connected' && (
        <>
          <div className="flex flex-col gap-1">
            <p className="text-lg font-semibold">Connected</p>
            <p role="status" className="text-sm text-secondary-foreground">
              {join.machine.alias} has joined and is online.
            </p>
          </div>
          <WhatNext machine={join.machine} />
        </>
      )}
      {join.name === 'timeout' && (
        <div className="flex flex-col gap-1">
          <p className="text-lg font-semibold">Approved</p>
          <p role="status" className="text-sm text-secondary-foreground">
            Answer yes on the machine to finish enrolling {alias}.
          </p>
          <p className="text-xs text-muted-foreground">It shows in your machines once it has joined.</p>
        </div>
      )}
      <div className="flex flex-col-reverse gap-2 self-stretch sm:flex-row sm:justify-center">
        <Button variant="outline" onClick={() => navigate('/machines')}>
          View machines
        </Button>
        {join.name === 'connected' && (
          <Button
            variant="outline"
            onClick={() => navigate(`/machines/${encodeURIComponent(join.machine.machine_id)}`)}
          >
            Open machine
          </Button>
        )}
      </div>
    </div>
  );
}

/** The machine has joined: a terminal or an app on it, in the dialogs
 * preset to it. The shared inventory is read first if it does not have the
 * machine online yet, so the dialog can offer it. */
function WhatNext({ machine }: { machine: MachineSummary }) {
  const dialogs = useDialogs();
  const inv = useInventory();
  const [busy, setBusy] = useState<'terminal' | 'app' | null>(null);
  const open = async (kind: 'terminal' | 'app') => {
    setBusy(kind);
    if (inv.machine(machine.machine_id)?.online !== true) await inv.reload();
    setBusy(null);
    dialogs.open({ kind, machineId: machine.machine_id });
  };
  const choice = (kind: 'terminal' | 'app', Icon: Icon, label: string, line: string) => (
    <Button
      variant="outline"
      className="h-auto justify-start gap-3 whitespace-normal p-3.5 text-left"
      disabled={busy !== null}
      onClick={() => void open(kind)}
    >
      <span
        aria-hidden="true"
        className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-subtle"
      >
        {busy === kind ? <CircleNotchIcon className="animate-spin" /> : <Icon />}
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span>{label}</span>
        <span className="text-xs font-normal text-muted-foreground" aria-hidden="true">
          {line}
        </span>
      </span>
    </Button>
  );
  return (
    <section className="flex flex-col gap-2.5 self-stretch text-left" aria-labelledby="what-next">
      <h2 id="what-next" className="text-sm font-medium">
        What next?
      </h2>
      <div className="grid gap-2 sm:grid-cols-2">
        {choice('terminal', TerminalWindowIcon, 'Open a terminal', 'A shell on this machine.')}
        {choice('app', AppWindowIcon, 'Connect a running app', 'A web app already listening on it.')}
      </div>
    </section>
  );
}

function Point({ children }: { children: ReactNode }) {
  return (
    <li className="flex gap-2">
      <CheckIcon className="mt-0.5 size-4 shrink-0 text-green-700" aria-hidden="true" />
      <span>{children}</span>
    </li>
  );
}

/** The flow's steps: 0 the command and the code (and the step-up before
 * it), 1 checking and approving, 2 the yes on the machine; 3 is all done. */
const STEPS = ['Get a code', 'Verify', 'Confirm on the machine'] as const;

function Steps({ current }: { current: number }) {
  return (
    <ol className="flex items-center gap-2 text-xs sm:text-sm" aria-label="Steps">
      {STEPS.map((label, i) => (
        <li
          key={label}
          className={cn('flex min-w-0 items-center gap-2', i === current ? 'flex-[2_0_auto]' : 'flex-1')}
          aria-current={i === current ? 'step' : undefined}
        >
          <span
            aria-hidden="true"
            className={cn(
              'grid size-6 shrink-0 place-items-center rounded-full font-mono text-xs font-semibold',
              i < current && 'bg-foreground text-background',
              i === current && 'bg-brand text-foreground',
              i > current && 'border border-input text-muted-foreground',
            )}
          >
            {i < current ? <CheckIcon className="size-3.5" /> : i + 1}
          </span>
          <span
            className={cn(
              i === current
                ? 'whitespace-nowrap font-medium'
                : 'truncate text-muted-foreground max-sm:sr-only',
            )}
          >
            {label}
          </span>
          {i < STEPS.length - 1 && <span aria-hidden="true" className="h-px min-w-3 flex-1 bg-input" />}
        </li>
      ))}
    </ol>
  );
}
