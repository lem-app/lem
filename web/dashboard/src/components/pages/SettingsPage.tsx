// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, LinkBreakIcon, ShieldCheckIcon, SignOutIcon } from '@phosphor-icons/react';
import { useId, useState, type ReactNode } from 'react';
import { linkUrl, stepUpUrl } from '@/api/client';
import type { MachineNotice } from '@/api/types';
import { useAgentViewOn, useLem, useLoad } from '@/app-context';
import { AgentAppearanceSettings } from '@/components/AgentAppearance';
import { BrowserNotifications } from '@/components/BrowserNotifications';
import { AddBrowserButton } from '@/components/dialogs/BrowserDialogs';
import { useFingerprint } from '@/components/dialogs/LinkMachineDialog';
import { PageHeader } from '@/components/brand';
import { PushNotifications } from '@/components/PushNotifications';
import { RelayUsage, useRelayUsage } from '@/components/RelayUsage';
import { AppearanceSettings } from '@/components/TerminalAppearance';
import { MachineChangeList, NOT_YOU, SessionList } from '@/components/SecurityLists';
import { initials } from '@/components/shell/AccountMenu';
import { SharingSection } from '@/components/sharing/OwnerSharing';
import { Button } from '@/components/ui/button';
import { Alert, Badge, Card, Skeleton } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { leavePage, problemCode } from '@/lib/sharing';
import { newRendererOn, setNewRenderer } from '@/runtime/renderer-pref';

function Section({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="flex flex-col gap-3" aria-labelledby={id}>
      <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 id={id} className="text-base font-semibold tracking-tight">
            {title}
          </h2>
          {description !== undefined && <p className="text-sm text-muted-foreground">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function Loading({ label }: { label: string }) {
  return (
    <div className="flex flex-col gap-2" role="status" aria-label={label}>
      <Skeleton className="h-16 rounded-xl" />
      <Skeleton className="h-16 rounded-xl" />
    </div>
  );
}

export function SettingsPage() {
  const { api, cfg, session, signOut, signOutEverywhere, workspace } = useLem();
  const device = workspace.device ?? null;
  const fingerprint = useFingerprint(device);
  const agentView = useAgentViewOn();
  const [list, reloadList] = useLoad(() => api.sessions(), 'sessions');
  const relay = useRelayUsage();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { user } = session;

  const everywhere = () => {
    setBusy(true);
    setError(null);
    signOutEverywhere().catch((e: unknown) => {
      setBusy(false);
      setError(e instanceof Error ? e.message : 'Failed.');
    });
  };

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
      <PageHeader
        title="Settings & security"
        description="Your account, where it is signed in, and the machines added to it."
      />

      <Section title="Account">
        <Card className="flex flex-wrap items-center gap-x-4 gap-y-3 p-5">
          <span
            aria-hidden="true"
            className="grid size-10 shrink-0 place-items-center rounded-full bg-highlight text-sm font-semibold text-foreground"
          >
            {initials(user.name)}
          </span>
          {/* At least 12rem: on a phone the button wraps below, not the details beside it. */}
          <dl className="flex min-w-48 flex-1 flex-col gap-0.5 text-sm">
            <dt className="sr-only">Name</dt>
            <dd className="truncate font-medium">{user.name}</dd>
            {user.email !== undefined && (
              <>
                <dt className="sr-only">Email</dt>
                <dd className="truncate text-muted-foreground">{user.email}</dd>
              </>
            )}
            {list.state === 'ok' && (
              <>
                <dt className="sr-only">Sign-in provider</dt>
                <dd className="flex items-center gap-1.5 text-muted-foreground">
                  <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Signed in with {list.value.provider}.</span>
                </dd>
              </>
            )}
          </dl>
          <Button variant="outline" size="sm" onClick={signOut}>
            <SignOutIcon aria-hidden="true" />
            Sign out of this browser
          </Button>
        </Card>
      </Section>

      <Section title="Sign-in providers">
        {list.state === 'loading' && <Loading label="Loading sign-in providers" />}
        {list.state === 'error' && <Alert variant="destructive">{list.message}</Alert>}
        {list.state === 'ok' && (
          <SignInProviders connected={list.value.connected ?? []} onChanged={reloadList} />
        )}
      </Section>

      <Section
        title="Sign-ins"
        description="Every browser signed in to your Lem account."
        action={
          !asking && (
            <Button variant="destructive-outline" size="sm" onClick={() => setAsking(true)}>
              <SignOutIcon aria-hidden="true" />
              Sign out everywhere
            </Button>
          )
        }
      >
        {asking && (
          <Alert variant="destructive" icon={SignOutIcon} role="alertdialog" aria-label="Sign out everywhere">
            <p className="font-medium">Sign out of Lem in every browser, this one included?</p>
            <p className="mt-1">
              Open terminals and apps close everywhere. Anyone using this account elsewhere must sign in
              again.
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
            <SessionList sessions={list.value.sessions} label="Sessions" />
          </Card>
        )}
      </Section>

      {device !== null && (
        <Section
          title="Browsers"
          description="Browsers that can open your machines."
          action={<AddBrowserButton />}
        >
          <Card className="p-5">
            <p className="text-sm" data-testid="settings-this-browser">
              <span className="text-muted-foreground">This browser: </span>
              <span className="font-medium">{device.name}</span>
              {fingerprint !== null && (
                <>
                  {' · '}
                  <span className="font-mono">{fingerprint}</span>
                </>
              )}
            </p>
          </Card>
        </Section>
      )}

      <Section title="Terminal">
        <Card className="p-5">
          <AppearanceSettings />
        </Card>
      </Section>

      {/* Every notification comes from the Agent view; without it the switches could do nothing. */}
      {agentView && (
        <Section title="Notifications" description="When a terminal needs you or finishes.">
          <Card className="p-5">
            <div className="flex flex-col gap-4">
              <BrowserNotifications absent />
              <PushNotifications />
            </div>
          </Card>
        </Section>
      )}

      {agentView && (
        <Section title="Agent view">
          <Card className="p-5">
            <AgentAppearanceSettings />
          </Card>
        </Section>
      )}

      {cfg.staging && (
        <Section title="This device">
          <Card className="p-5">
            <NewRenderer />
          </Card>
        </Section>
      )}

      <SharingSection />

      <Section title="Machine changes" description="Machines added or re-keyed in the last 90 days.">
        {list.state === 'loading' && <Loading label="Loading machine changes" />}
        {list.state === 'error' && (
          <p className="text-sm text-muted-foreground">Not shown: the list could not be read.</p>
        )}
        {list.state === 'ok' && (
          <MachineChanges
            changes={list.value.machine_changes ?? []}
            more={list.value.machine_changes_more === true}
          />
        )}
      </Section>

      {relay !== null && (
        <Section
          title="Relay usage"
          description="Traffic relayed when a direct connection is not possible. What is shared with you has its own allowance."
        >
          <Card className="p-5">
            <RelayUsage usage={relay} />
          </Card>
        </Section>
      )}
    </div>
  );
}

// Connect is a navigation through the provider's sign-in; the control plane attaches the account it
// returns to this one. The last connected provider cannot be disconnected.
function SignInProviders({ connected, onChanged }: { connected: string[]; onChanged: () => void }) {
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
            // Settings again after the sign-in; the person presses Disconnect once more.
            leavePage.to(stepUpUrl('/settings'));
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
                    <a href={session.step_up_fresh ? linkUrl(p.slug, '/settings') : stepUpUrl('/settings')}>
                      Connect
                    </a>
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

// Kept in this browser; a terminal opened after the change draws by it. On staging only.
function NewRenderer() {
  const id = useId();
  const [on, setOn] = useState(() => newRendererOn(true));
  return (
    <div className="flex items-center justify-between gap-3">
      <label htmlFor={id} className="text-sm font-medium">
        New terminal renderer
      </label>
      <Switch
        id={id}
        checked={on}
        onCheckedChange={(v) => {
          setNewRenderer(v);
          setOn(newRendererOn(true));
        }}
      />
    </div>
  );
}

function MachineChanges({ changes, more }: { changes: MachineNotice[]; more: boolean }) {
  return (
    <>
      {changes.length === 0 ? (
        <p className="text-sm text-muted-foreground">None.</p>
      ) : (
        <Card>
          <MachineChangeList changes={changes} label="Machine changes" />
        </Card>
      )}
      {more && <p className="text-xs text-muted-foreground">The {changes.length} most recent.</p>}
      <p className="text-xs text-muted-foreground">{NOT_YOU}</p>
    </>
  );
}
