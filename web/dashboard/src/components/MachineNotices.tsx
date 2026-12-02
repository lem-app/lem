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
 * device, the notices shown up to the newest (by seq, which tells two
 * confirmations in one second apart); a machine added or re-keyed after
 * that brings the banner back. It shows for 14 days otherwise. The CP gives
 * at most the newest 20; "20+" says there were more, and dismissing covers
 * them too (the sign-ins page lists them).
 *
 * The notices are read again (GET /v1/me) when the tab becomes visible or
 * gains focus, at most every 30 s, so a dismissal in another tab, or a
 * machine added meanwhile, shows without a reload.
 */

import { useEffect, useState } from 'react';
import { LoaderCircle, ShieldAlert } from 'lucide-react';
import type { MachineNotice } from '@/api/types';
import { useLem } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import { navigate } from '@/lib/router';

/** At most one refetch of the notices per this long, on focus or visibility. */
export const REFRESH_MS = 30_000;

const when = (ms: number): string =>
  new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const verb = (n: MachineNotice): string => (n.kind === 'added' ? 'approved' : 're-keyed');

export function noticeText(n: MachineNotice): string {
  const from = n.network !== undefined ? ` from ${n.network}` : '';
  return `Machine ${n.alias} ${verb(n)} ${when(n.at)}${from}.`;
}

/**
 * The banner's one line: the notice itself, or a count and the first names;
 * "20+" when the CP said there were more than it gave.
 */
export function noticeSummary(notices: MachineNotice[], more = false): string {
  const [only] = notices;
  if (notices.length === 1 && only !== undefined && !more) return noticeText(only);
  const names = notices.slice(0, 3).map((n) => `${n.alias} ${verb(n)}`);
  const rest = more ? ', and more' : notices.length > 3 ? `, and ${notices.length - 3} more` : '';
  return `${notices.length}${more ? '+' : ''} machine changes: ${names.join(', ')}${rest}.`;
}

export function MachineNotices({ notices, more = false }: { notices: MachineNotice[]; more?: boolean }) {
  const { api } = useLem();
  const [current, setCurrent] = useState({ notices, more });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    let last = Date.now(); // the session's notices were just read
    const refresh = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < REFRESH_MS) return;
      last = Date.now();
      api.me().then(
        (me) => {
          if (live && me !== null) setCurrent({ notices: me.notices ?? [], more: me.notices_more === true });
        },
        () => {},
      );
    };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      live = false;
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [api]);

  const shown = current.notices;
  if (shown.length === 0) return null;
  const newest = Math.max(...shown.map((n) => n.seq));

  const dismiss = () => {
    setBusy(true);
    setFailed(false);
    api
      .ackNotices(newest)
      .then(
        () => setCurrent((c) => ({ notices: c.notices.filter((n) => n.seq > newest), more: false })),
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
          {noticeSummary(shown, current.more)} <span className="font-medium">Not you?</span>
          {failed && <span className="text-amber-900"> Could not dismiss; try again.</span>}
        </p>
        <div className="flex shrink-0 gap-1.5">
          <Button size="xs" variant="outline" onClick={() => navigate('/settings')}>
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

/**
 * The whole history, on the sign-ins page: dismissing the banner hides none
 * of it. The CP gives the newest 50; more says there were others.
 */
export function MachineChanges({ changes, more = false }: { changes: MachineNotice[]; more?: boolean }) {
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
            <li key={n.seq}>{noticeText(n)}</li>
          ))}
        </ul>
      )}
      {more && <p className="text-xs text-muted-foreground">The {changes.length} most recent.</p>}
      <p className="text-xs text-muted-foreground">
        Not you? Remove the machine, sign out everywhere, and secure your sign-in provider account.
      </p>
    </section>
  );
}
