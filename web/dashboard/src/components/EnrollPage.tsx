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
 */

import { useState, type FormEvent } from 'react';
import { useLem, useLoad } from '@/app-context';
import { normaliseUserCode, ProblemError, stepUpUrl } from '@/api/client';
import type { EnrollmentLookupResponse } from '@/api/types';
import { WireError } from '@/api/wire';
import { Button } from '@/components/ui/button';
import { Alert, Card, CardContent, CardHeader, CardTitle, Input, Label } from '@/components/ui/card';
import { navigate } from '@/lib/router';

type Phase =
  | { name: 'code' }
  | { name: 'review'; code: string; found: EnrollmentLookupResponse }
  | { name: 'done'; alias: string };

export function EnrollPage() {
  const { api, session } = useLem();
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
    } else if (e instanceof ProblemError) setError(e.problem.title);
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
      await api.approveEnrollment({
        user_code: phase.code,
        enrollment_id: phase.found.enrollment_id,
        tenant_id: session.tenant.id,
        // A new machine is named here; a replacement keeps the name of the
        // machine it replaces (ADR-0002 §11), and the contract takes one or
        // the other, never both.
        ...(replaces === '' ? { alias: alias.trim() } : { replaces_machine_id: replaces }),
      });
      setPhase({
        name: 'done',
        alias:
          (replaces === '' ? alias.trim() : '') ||
          (machines.state === 'ok'
            ? (machines.value.machines.find((m) => m.machine_id === replaces)?.alias ?? '')
            : ''),
      });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="max-w-xl">
      <CardHeader>
        <CardTitle>Enroll a machine</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error !== null && <Alert variant="destructive">{error}</Alert>}
        {stepUp && phase.name !== 'done' && (
          <Alert>
            <p>Approving a machine needs a recent sign-in.</p>
            <Button asChild size="sm" className="mt-2">
              <a href={stepUpUrl('/enroll')}>Confirm it is you</a>
            </Button>
          </Alert>
        )}
        {phase.name === 'code' && !stepUp && (
          <form className="flex flex-col gap-3" onSubmit={(e) => void lookup(e)}>
            <p className="text-sm">
              Type a code only if <code>lem-agent enroll</code> is showing it on a machine in front of you.
              Never type a code someone sent you.
            </p>
            <div className="flex flex-col gap-1">
              <Label htmlFor="user-code">Code</Label>
              <Input
                id="user-code"
                autoComplete="off"
                spellCheck={false}
                value={code}
                maxLength={12}
                onChange={(e) => setCode(e.target.value)}
              />
            </div>
            <Button type="submit" disabled={busy}>
              {busy ? 'Looking up…' : 'Continue'}
            </Button>
          </form>
        )}
        {phase.name === 'review' && !stepUp && (
          <div className="flex flex-col gap-3">
            <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-neutral-600">Machine name</dt>
              <dd>{phase.found.hints.hostname ?? 'not given'}</dd>
              <dt className="text-neutral-600">System</dt>
              <dd>
                {[phase.found.hints.os, phase.found.hints.agent_version].filter(Boolean).join(', ') ||
                  'not given'}
              </dd>
              <dt className="text-neutral-600">Key fingerprint</dt>
              <dd>
                <code data-testid="key-fingerprint">{phase.found.key_fingerprint}</code>
              </dd>
              <dt className="text-neutral-600">Started from</dt>
              <dd>{phase.found.start_network}</dd>
            </dl>
            <p className="text-sm">
              Check that the fingerprint matches the one the machine shows. Approving adds this machine to
              your account: you will be able to open terminals and apps on it, which run as the user that
              started the agent. The machine gets no access to your account or your other machines. The
              machine then asks for a final <code>yes</code> before it joins.
            </p>
            <p className="text-sm" data-testid="approver">
              Approving as {session.user.name}
              {session.user.email !== undefined ? ` (${session.user.email})` : ''}, into {session.tenant.name}
              .
            </p>
            {session.user.email === undefined && (
              <Alert>
                No email on this account. The machine will show your name and sign-in provider instead, so
                check those before you answer yes there.
              </Alert>
            )}
            {replaces === '' ? (
              <div className="flex flex-col gap-1">
                <Label htmlFor="alias">Name it</Label>
                <Input id="alias" value={alias} maxLength={64} onChange={(e) => setAlias(e.target.value)} />
              </div>
            ) : (
              <p className="text-sm" data-testid="keeps-name">
                It keeps the name{' '}
                {machines.state === 'ok'
                  ? (machines.value.machines.find((m) => m.machine_id === replaces)?.alias ?? '')
                  : ''}
                , and that machine&apos;s old key stops working.
              </p>
            )}
            {machines.state === 'ok' && machines.value.machines.length > 0 && (
              <div className="flex flex-col gap-1">
                <Label htmlFor="replaces">This replaces (optional)</Label>
                <select
                  id="replaces"
                  className="h-9 rounded-md border border-neutral-300 bg-white px-2 text-sm"
                  value={replaces}
                  onChange={(e) => setReplaces(e.target.value)}
                >
                  <option value="">No machine: it is new</option>
                  {machines.value.machines.map((m) => (
                    <option key={m.machine_id} value={m.machine_id}>
                      {m.alias}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="flex gap-2">
              <Button
                onClick={() => void approve()}
                disabled={busy || (alias.trim() === '' && replaces === '')}
              >
                {busy ? 'Approving…' : 'Approve'}
              </Button>
              <Button variant="outline" onClick={() => setPhase({ name: 'code' })}>
                Cancel
              </Button>
            </div>
          </div>
        )}
        {phase.name === 'done' && (
          <div className="flex flex-col gap-3">
            <Alert>Approved. Answer yes on the machine to finish enrolling {phase.alias}.</Alert>
            <Button variant="outline" onClick={() => navigate('/')}>
              Back to machines
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
