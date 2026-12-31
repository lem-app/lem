// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, LinkBreakIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert, Badge, Card } from '@lem/design-system/react/card';
import { linkUrl, stepUpUrl } from '@/api/client';
import type { SessionListResponse } from '@/api/types';
import { useLem, type Loaded } from '@/app-context';
import { SettingsSection } from '@/components/pages/SettingsSection';
import { settingsPath } from '@/lib/settings-pages';
import { leavePage, problemCode } from '@/lib/sharing';
import { Loading } from './Loading';

const HERE = settingsPath('account');

export function SignInProviders({
  list,
  onChanged,
}: {
  list: Loaded<SessionListResponse>;
  onChanged: () => void;
}) {
  return (
    <SettingsSection title="Sign-in providers">
      {list.state === 'loading' && <Loading label="Loading sign-in providers" />}
      {list.state === 'error' && <Alert variant="destructive">{list.message}</Alert>}
      {list.state === 'ok' && <Providers connected={list.value.connected ?? []} onChanged={onChanged} />}
    </SettingsSection>
  );
}

// Connect is a navigation through the provider's sign-in; the control plane attaches the account it
// returns to this one. The last connected provider cannot be disconnected.
function Providers({ connected, onChanged }: { connected: string[]; onChanged: () => void }) {
  const { api, cfg, session } = useLem();
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const many = connected.length > 1;
  const named = cfg.providers.find((p) => p.slug === asking);

  const disconnect = (slug: string) => {
    setBusy(true);
    setError(null);
    api.disconnectIdentity(slug).then(
      () => {
        setBusy(false);
        setAsking(null);
        onChanged();
      },
      (e: unknown) => {
        setBusy(false);
        switch (problemCode(e)) {
          case 'reauth_required':
            // This page again after the sign-in; the person presses Disconnect once more.
            leavePage.to(stepUpUrl(HERE));
            return;
          case 'conflict':
            setError('Not disconnected: this account needs another way to sign in that this Lem admits.');
            return;
        }
        setError(e instanceof Error ? e.message : 'Failed.');
      },
    );
  };

  return (
    <>
      {named !== undefined && (
        <Alert
          variant="destructive"
          icon={LinkBreakIcon}
          role="alertdialog"
          aria-label={`Disconnect ${named.name}`}
        >
          <p className="font-medium">Disconnect {named.name}?</p>
          <p className="mt-1">
            You can no longer sign in with it. Browsers signed in with it are signed out.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => disconnect(named.slug)}>
              {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
              {busy ? 'Disconnecting…' : `Disconnect ${named.name}`}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setAsking(null)}>
              Cancel
            </Button>
          </div>
        </Alert>
      )}
      {error !== null && <Alert variant="destructive">{error}</Alert>}
      <Card>
        <ul className="divide-y divide-border" aria-label="Sign-in providers">
          {cfg.providers.map((p) => {
            const on = connected.includes(p.slug);
            return (
              <li key={p.slug} className="flex items-center gap-3 px-5 py-3.5 text-sm">
                <span className="min-w-0 flex-1 truncate font-medium">{p.name}</span>
                {on && <Badge variant="muted">Connected</Badge>}
                {on && many && (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => setAsking(p.slug)}>
                    Disconnect
                  </Button>
                )}
                {!on && (
                  <Button asChild size="sm" variant="outline">
                    <a href={session.step_up_fresh ? linkUrl(p.slug, HERE) : stepUpUrl(HERE)}>Connect</a>
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </Card>
    </>
  );
}
