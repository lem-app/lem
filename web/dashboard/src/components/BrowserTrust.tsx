// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { stepUpUrl } from '@/api/client';
import { useLem, useTrust } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import { tabStorage } from '@/lib/sharing';
import { cn } from '@/lib/utils';
import { askOnReturn } from '@/session/trust';

const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { timeStyle: 'short' });

// Trusting goes through the provider and comes back to the question: the press alone trusts nothing.
export function BrowserTrust() {
  const { api, sessionChanged } = useLem();
  const trust = useTrust();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stop = () => {
    setBusy(true);
    setError(null);
    api
      .untrustBrowser()
      .then(sessionChanged)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Failed.'))
      .finally(() => setBusy(false));
  };

  return (
    <div className="flex flex-col gap-3 border-t border-border px-5 py-3.5 text-sm">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <p className={cn('flex-1 text-secondary-foreground', !trust.trusted && 'min-w-48')}>
          {trust.trusted
            ? 'You trust this browser.'
            : `You're signed in here until ${clock(trust.endsAt)}, or until you close this browser.`}
        </p>
        {trust.trusted ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={stop}>
            {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
            Stop trusting
          </Button>
        ) : (
          <Button asChild variant="outline" size="sm">
            <a href={stepUpUrl('/settings')} onClick={() => askOnReturn(tabStorage())}>
              Trust this browser
            </a>
          </Button>
        )}
      </div>
      {error !== null && <Alert variant="destructive">{error}</Alert>}
    </div>
  );
}

const MINUTE = 60_000;
export const LAST_MINUTES = 10 * MINUTE;

// So that nobody is cut off by surprise.
export function EndingSoon() {
  const { signInAgain } = useLem();
  const trust = useTrust();
  const endsAt = trust.trusted ? null : trust.endsAt;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (endsAt === null) return;
    const look = () => setNow(Date.now());
    const timer = setInterval(look, MINUTE / 2);
    document.addEventListener('visibilitychange', look);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', look);
    };
  }, [endsAt]);
  if (endsAt === null || endsAt - now > LAST_MINUTES) return null;
  return (
    <Alert icon={null} className="mb-4 py-2" data-testid="ending-soon">
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 text-balance">You&apos;ll be signed out here at {clock(endsAt)}.</p>
        <Button size="xs" className="shrink-0" onClick={signInAgain}>
          Sign in again
        </Button>
      </div>
    </Alert>
  );
}
