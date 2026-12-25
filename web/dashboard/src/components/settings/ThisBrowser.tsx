// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, SignOutIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { useLem, useSignInEnd } from '@/app-context';
import { NOT_TRUSTED } from '@/components/TrustQuestion';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import { settingsPath } from '@/lib/settings-pages';
import { tabStorage } from '@/lib/sharing';
import { clock } from '@/lib/utils';
import { pressTrust } from '@/session/trust-press';

/** What can be done about the sign-in of this browser: on its own row, and without one while there is none. */
export function ThisBrowser() {
  const { api, session, sessionChanged, signOut } = useLem();
  const endsAt = useSignInEnd();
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
  const start = () => {
    if (!pressTrust(tabStorage(), session, settingsPath('security'))) setError(NOT_TRUSTED);
  };

  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="text-secondary-foreground">
        {endsAt === null
          ? 'You trust this browser.'
          : `You're signed in here until ${clock(endsAt)}, or until you close this browser.`}
      </p>
      <div className="flex flex-wrap gap-2">
        {endsAt === null ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={stop}>
            {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
            Stop trusting
          </Button>
        ) : (
          <Button variant="outline" size="sm" onClick={start}>
            Trust this browser
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={signOut}>
          <SignOutIcon aria-hidden="true" />
          Sign out of this browser
        </Button>
      </div>
      {error !== null && <Alert variant="destructive">{error}</Alert>}
    </div>
  );
}
