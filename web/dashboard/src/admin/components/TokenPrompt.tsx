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

// The access-token prompt: shown while no token is held, and when the
// control plane refuses the one held (lem-control restarted). A pasted
// token is checked against the service before it is kept; the page the
// operator asked for (the URL is unchanged) shows once it is accepted.

import { KeyIcon } from '@phosphor-icons/react';
import { useRef, useState } from 'react';
import { CommandBox, LemLogo } from '@/components/brand';
import { Button } from '@/components/ui/button';
import { Alert, Card, Input, Label } from '@/components/ui/card';
import { AdminError, describeError } from '../api/client';
import { useApi } from '../lib/resource';
import { plausibleToken, type TokenStore } from '../lib/token';

export const TOKEN_COMMAND = 'ssh ubuntu@<control-plane host> cat /var/lib/lem/admin/admin.token';
export const WRONG_TOKEN =
  'That token was not accepted. It changes whenever lem-control restarts: fetch it again.';
export const EXPIRED_TOKEN = 'The access token has expired: lem-control restarted. Fetch the new one.';

export function TokenPrompt({ store, expired }: { store: TokenStore; expired: boolean }) {
  const api = useApi();
  // Uncontrolled: React would mirror a controlled value into the input's
  // value attribute, putting the token in the page's HTML.
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    const token = (input.current?.value ?? '').trim();
    if (token === '') {
      setError('Paste the token first.');
      return;
    }
    if (!plausibleToken(token)) {
      setError(WRONG_TOKEN);
      return;
    }
    setBusy(true);
    setError(null);
    api.check(token).then(
      () => {
        if (input.current !== null) input.current.value = '';
        store.set(token);
      },
      (e: unknown) => {
        setBusy(false);
        setError(
          e instanceof AdminError && e.kind === 'token' ? WRONG_TOKEN : describeError(e, 'the service'),
        );
      },
    );
  };
  const notice = error ?? (expired ? EXPIRED_TOKEN : null);
  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-4 py-10">
      <div className="flex w-full max-w-2xl flex-col gap-6">
        <div className="flex items-center gap-2.5">
          <LemLogo className="h-[18px]" title="Lem admin" />
          <span className="rounded bg-foreground px-1.5 py-0.5 font-mono text-[11px] font-semibold tracking-wide text-background uppercase">
            Admin
          </span>
        </div>
        <Card className="flex flex-col gap-5 p-6 sm:p-8">
          <div className="flex flex-col gap-2">
            <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
              <KeyIcon className="size-5" weight="regular" aria-hidden="true" />
              Paste the access token
            </h1>
            <p className="text-sm text-secondary-foreground">
              lem-control makes a new one each time it starts; it keeps other programs on this computer out.
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <CommandBox command={TOKEN_COMMAND} />
            <p className="text-xs text-muted-foreground">
              The host you forwarded from; your SSH user must be in the{' '}
              <code className="font-mono">lem-admin</code> group.
            </p>
          </div>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="admin-token">Access token</Label>
              <div className="flex gap-2">
                <Input
                  id="admin-token"
                  name="admin-token"
                  type="password"
                  className="font-mono"
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  autoFocus
                  aria-invalid={error !== null}
                  aria-describedby={notice !== null ? 'admin-token-notice' : undefined}
                  ref={input}
                />
                <Button type="submit" disabled={busy}>
                  Open
                </Button>
              </div>
            </div>
            {notice !== null && (
              <Alert id="admin-token-notice" variant={error !== null ? 'destructive' : 'warning'}>
                {notice}
              </Alert>
            )}
          </form>
        </Card>
      </div>
    </main>
  );
}
