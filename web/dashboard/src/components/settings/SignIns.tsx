// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, SignOutIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert, Badge, Card } from '@lem/design-system/react/card';
import type { SessionInfo, SessionListResponse } from '@/api/types';
import { useLem, useLock, type Loaded } from '@/app-context';
import { SignOutOthersDialog } from '@/components/lock/SignOutOthers';
import { SettingsSection } from '@/components/pages/SettingsSection';
import { SessionList } from '@/components/SecurityLists';
import { Loading } from './Loading';
import { ThisBrowser } from './ThisBrowser';

// This one goes by the person's word, which the list may not have yet.
const thisFirst = (sessions: readonly SessionInfo[], trusted: boolean): SessionInfo[] =>
  sessions
    .map((s) => (s.current && !trusted ? { ...s, short: true as const } : s))
    .sort((a, b) => Number(b.current) - Number(a.current));

export function SignIns({ list, onChanged }: { list: Loaded<SessionListResponse>; onChanged: () => void }) {
  const { signOutEverywhere } = useLem();
  const [asking, setAsking] = useState(false);
  const [others, setOthers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listed = list.state === 'ok' && list.value.sessions.some((s) => s.current);
  const { state, trusted } = useLock();
  const unlocked = state === 'open';

  const everywhere = () => {
    setBusy(true);
    setError(null);
    signOutEverywhere().catch((e: unknown) => {
      setBusy(false);
      setError(e instanceof Error ? e.message : 'Failed.');
    });
  };

  return (
    <SettingsSection
      title="Sign-ins"
      description="Every browser signed in to your Lem account."
      action={
        // Under Lock a passkey keeps the others out, and this browser need not go with them.
        unlocked ? (
          <Button variant="destructive-outline" size="sm" onClick={() => setOthers(true)}>
            <SignOutIcon aria-hidden="true" />
            Sign out other browsers
          </Button>
        ) : (
          !asking && (
            <Button variant="destructive-outline" size="sm" onClick={() => setAsking(true)}>
              <SignOutIcon aria-hidden="true" />
              Sign out everywhere
            </Button>
          )
        )
      }
    >
      {others && <SignOutOthersDialog close={() => setOthers(false)} onEnded={onChanged} />}
      {asking && !unlocked && (
        <Alert variant="destructive" icon={SignOutIcon} role="alertdialog" aria-label="Sign out everywhere">
          <p className="font-medium">Sign out of Lem in every browser, this one included?</p>
          <p className="mt-1">
            Open terminals and apps close everywhere. Anyone using this account elsewhere must sign in again.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" variant="destructive" disabled={busy} onClick={everywhere}>
              {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
              {busy ? 'Signing out…' : 'Sign out of every session'}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setAsking(false)}>
              Cancel
            </Button>
          </div>
        </Alert>
      )}
      {error !== null && <Alert variant="destructive">{error}</Alert>}
      {list.state === 'loading' && <Loading label="Loading sign-ins" />}
      {list.state === 'error' && <Alert variant="destructive">{list.message}</Alert>}
      {list.state === 'ok' && (
        <Card>
          <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
            <p className="text-sm text-secondary-foreground">Active sessions</p>
            <Badge variant="muted">{list.value.sessions.length} active</Badge>
          </div>
          <SessionList
            sessions={thisFirst(list.value.sessions, trusted)}
            label="Sessions"
            own={<ThisBrowser />}
          />
        </Card>
      )}
      {!listed && <ThisBrowser />}
    </SettingsSection>
  );
}
