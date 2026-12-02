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
 * The banner on every page of every session after a machine is added to the
 * account or re-keyed (ADR-0007 §3.4): the after-the-fact defence against
 * someone holding the account who approves their own machine or replaces
 * one of the owner's. There is no email channel, so this is where the owner
 * learns of it.
 *
 * One line, so it costs the workspace little: what changed, "Review" (the
 * sign-ins page, which keeps the whole history and says what to do) and
 * "Dismiss". Dismissing acknowledges, on the CP and for the user on every
 * device, the notices shown up to the newest; a machine added or re-keyed
 * after that brings the banner back. It shows for 14 days otherwise.
 */

import { useState } from 'react';
import { LoaderCircle, ShieldAlert } from 'lucide-react';
import type { MachineNotice } from '@/api/types';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import { navigate } from '@/lib/router';

const when = (ms: number): string =>
  new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const verb = (n: MachineNotice): string => (n.kind === 'added' ? 'approved' : 're-keyed');

export function noticeText(n: MachineNotice): string {
  const from = n.network !== undefined ? ` from ${n.network}` : '';
  return `Machine ${n.alias} ${verb(n)} ${when(n.at)}${from}.`;
}

/** The banner's one line: the notice itself, or a count and the first names. */
export function noticeSummary(notices: MachineNotice[]): string {
  const [only] = notices;
  if (notices.length === 1 && only !== undefined) return noticeText(only);
  const names = notices.slice(0, 3).map((n) => `${n.alias} ${verb(n)}`);
  const more = notices.length > 3 ? `, and ${notices.length - 3} more` : '';
  return `${notices.length} machine changes: ${names.join(', ')}${more}.`;
}

export function MachineNotices({ notices }: { notices: MachineNotice[] }) {
  const { api } = useLem();
  // Dismissed in this tab up to this time; the CP holds it for later loads.
  const [through, setThrough] = useState(-1);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const shown = notices.filter((n) => n.at > through);
  if (shown.length === 0) return null;
  const newest = Math.max(...shown.map((n) => n.at));

  const dismiss = () => {
    setBusy(true);
    setFailed(false);
    api
      .ackNotices(newest)
      .then(
        () => setThrough(newest),
        () => setFailed(true),
      )
      .finally(() => setBusy(false));
  };

  return (
    <Alert
      variant="warning"
      icon={ShieldAlert}
      className="mb-4 py-2"
      data-testid="machine-notices"
      aria-label="Recent machine changes"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <p className="min-w-0 flex-1">
          {noticeSummary(shown)} <span className="font-medium">Not you?</span>
          {failed && <span className="text-amber-900"> Could not dismiss; try again.</span>}
        </p>
        <div className="flex shrink-0 gap-1.5">
          <Button size="xs" variant="outline" onClick={() => navigate('/sessions')}>
            Review
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={dismiss}>
            {busy && <LoaderCircle className="animate-spin" aria-hidden="true" />}
            Dismiss
          </Button>
        </div>
      </div>
    </Alert>
  );
}

/** The whole history, on the sign-ins page: dismissing the banner hides none of it. */
export function MachineChanges({ changes }: { changes: MachineNotice[] }) {
  return (
    <section className="flex flex-col gap-2" aria-labelledby="machine-changes">
      <h2 id="machine-changes" className="text-sm font-medium">
        Machines added or re-keyed, last 90 days
      </h2>
      {changes.length === 0 ? (
        <p className="text-sm text-muted-foreground">None.</p>
      ) : (
        <ul
          className="flex flex-col gap-1 rounded-xl border border-border bg-surface px-5 py-3.5 text-sm"
          aria-label="Machine changes"
        >
          {changes.map((n) => (
            <li key={`${n.machine_id}-${n.at}`}>{noticeText(n)}</li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        Not you? Remove the machine, sign out everywhere, and secure your sign-in provider account.
      </p>
    </section>
  );
}
