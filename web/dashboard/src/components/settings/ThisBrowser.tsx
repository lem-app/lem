// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { SignOutIcon } from '@phosphor-icons/react';
import { useId, useState, useSyncExternalStore } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert } from '@lem/design-system/react/card';
import { Switch } from '@lem/design-system/react/switch';
import { useLem, useLock, useSignInEnd } from '@/app-context';
import { NOT_TRUSTED } from '@/components/TrustQuestion';
import { delegatedLine } from '@/lib/own-tab';
import { settingsPath } from '@/lib/settings-pages';
import { tabStorage } from '@/lib/sharing';
import { clock } from '@/lib/utils';
import { keepsScreens, setKeepsScreens, watchKeepsScreens } from '@/runtime/screens-pref';
import { pressTrust } from '@/session/trust-press';

/** What can be done about the sign-in of this browser: on its own row, and without one while there is none. */
export function ThisBrowser() {
  const { session, signOut, stopTrusting } = useLem();
  const endsAt = useSignInEnd();
  const { trusted } = useLock();
  const [error, setError] = useState<string | null>(null);

  const start = () => {
    if (!pressTrust(tabStorage(), session, settingsPath('security'))) setError(NOT_TRUSTED);
  };

  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="text-secondary-foreground">
        {endsAt !== null
          ? `You're signed in here until ${clock(endsAt)}, or until you close this browser.`
          : trusted
            ? 'You trust this browser.'
            : [
                'You stopped trusting this browser. Waiting for that to be confirmed.',
                delegatedLine(localStorage),
              ]
                .filter((line) => line !== null)
                .join(' ')}
      </p>
      {endsAt === null && trusted && session.screen_half !== undefined && <KeepsScreens />}
      <div className="flex flex-wrap gap-2">
        {endsAt === null ? (
          <Button variant="outline" size="sm" onClick={stopTrusting}>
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

function KeepsScreens() {
  const id = useId();
  const on = useSyncExternalStore(watchKeepsScreens, keepsScreens);
  return (
    <div className="flex items-center justify-between gap-3">
      <label htmlFor={id} className="font-medium">
        Show the last screen after a refresh
      </label>
      <Switch id={id} checked={on} onCheckedChange={setKeepsScreens} />
    </div>
  );
}
