// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The account's browsers as the roster itself lists them: every name, time and fingerprint here
// comes from entries a browser of the account signed, never from the control plane's word. The
// control plane can hold a change back from this page; it cannot make one up or hide one this page
// holds, and a roster it shows that went another way is reported, not shown.

import { useCallback, useEffect, useState } from 'react';
import {
  BrowsersIcon,
  CircleNotchIcon,
  DesktopIcon,
  DeviceMobileIcon,
  HardDrivesIcon,
  ShieldWarningIcon,
  SignOutIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useLem } from '@/app-context';
import { RemoveMachineDialog } from '@/components/MachineView';
import { Button } from '@/components/ui/button';
import { Alert, Badge, Card } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { BrowserRow, Device, RosterNotice, RosterState } from '@/device/device';
import { cn, since } from '@/lib/utils';

export const ROSTER_COPY = {
  unnamed: 'Unnamed browser',
  thisBrowser: 'This browser',
  removeBody:
    'It can no longer open your machines. Each machine refuses it from its next connection, and closes what it has open then.',
  forget: 'Sign out and forget this browser',
  forgetBody:
    'Its keys are deleted here and it is removed from your account. To use it again, add it from another browser.',
  forgetLast:
    'This is the only browser on your account. Once it is forgotten, each machine opens again only after you run lem approve --replace on it.',
  forgetKept:
    "This browser's keys are deleted. It is still listed on your account: remove it from another browser's Settings.",
  removed: 'A browser of your account removed this one. It can no longer open your machines.',
  fork: 'Roster conflict: your browsers were shown different lists of browsers. This browser changes neither.',
  gap: "This browser's list of browsers is too old to check against your account's.",
} as const;

export interface RosterView {
  state: RosterState;
  browsers: BrowserRow[] | null;
  notices: RosterNotice[];
}

// The roster as this page holds it, read again whenever the device says it changed.
export function useRoster(device: Device | null): RosterView & { reload: () => void } {
  const [view, setView] = useState<RosterView>({ state: 'ok', browsers: null, notices: [] });
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => device?.subscribe(reload), [device, reload]);
  useEffect(() => {
    if (device === null) return;
    let live = true;
    void Promise.all([device.browsers(), device.notices()]).then(
      ([browsers, notices]) => live && setView({ state: device.rosterState(), browsers, notices }),
      () => live && setView((v) => ({ ...v, state: device.rosterState() })),
    );
    return () => {
      live = false;
    };
  }, [device, tick]);
  return { ...view, reload };
}

const isPhone = (name: string | null) => /iPhone|iPad|Android/i.test(name ?? '');

function Added({ b }: { b: BrowserRow }) {
  if (b.addedAt === null) return null;
  return (
    <>
      {' · '}Added {since(b.addedAt)}
      {b.addedBy !== null && <> by {b.addedBy}</>}
    </>
  );
}

// Settings: every browser on the roster, this one first and marked.
export function BrowserList({ device }: { device: Device }) {
  const { browsers, reload } = useRoster(device);
  // Compared with the account's roster again on opening: a removal made in another browser since
  // this page loaded shows here.
  useEffect(() => {
    void device.sync().catch(() => {});
  }, [device]);
  const [removing, setRemoving] = useState<BrowserRow | null>(null);
  const [forgetting, setForgetting] = useState(false);
  if (browsers === null) return null;
  return (
    <Card>
      <ul className="divide-y divide-border" aria-label="Browsers" data-testid="browser-list">
        {browsers.map((b) => {
          const Icon = isPhone(b.name) ? DeviceMobileIcon : DesktopIcon;
          const name = b.name ?? ROSTER_COPY.unnamed;
          return (
            <li
              key={b.fingerprint}
              data-testid={b.me ? 'settings-this-browser' : undefined}
              className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3.5 gap-y-2.5 px-5 py-3.5 text-sm sm:grid-cols-[auto_minmax(0,1fr)_auto]"
            >
              <span
                aria-hidden="true"
                className={cn(
                  'grid size-9 shrink-0 place-items-center rounded-lg border',
                  b.me
                    ? 'border-foreground bg-foreground text-background'
                    : 'border-border bg-subtle text-muted-foreground',
                )}
              >
                <Icon className="size-4" />
              </span>
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-medium break-words" data-testid="browser-name">
                    {name}
                  </span>
                  {b.me && <Badge variant="success">{ROSTER_COPY.thisBrowser}</Badge>}
                </span>
                <span className="text-xs text-muted-foreground">
                  <code className="font-mono text-[11px]" data-testid="browser-fingerprint">
                    {b.fingerprint}
                  </code>
                  <Added b={b} />
                </span>
              </div>
              {b.me ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="col-start-2 justify-self-start sm:col-start-3"
                  onClick={() => setForgetting(true)}
                >
                  <SignOutIcon aria-hidden="true" />
                  Forget
                </Button>
              ) : (
                <Button
                  variant="destructive-outline"
                  size="sm"
                  className="col-start-2 justify-self-start sm:col-start-3"
                  aria-label={`Remove ${name}`}
                  onClick={() => setRemoving(b)}
                >
                  <TrashIcon aria-hidden="true" />
                  Remove
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {removing !== null && (
        <RemoveBrowserDialog
          device={device}
          browser={removing}
          onClose={() => {
            setRemoving(null);
            reload();
          }}
          onRemoved={reload}
        />
      )}
      {forgetting && (
        <ForgetBrowserDialog
          device={device}
          last={browsers.length === 1}
          onClose={() => setForgetting(false)}
        />
      )}
    </Card>
  );
}

export function RemoveBrowserDialog({
  device,
  browser,
  onClose,
  onRemoved,
}: {
  device: Device;
  browser: { dk: Uint8Array; name: string | null; fingerprint: string };
  onClose: () => void;
  onRemoved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = browser.name ?? ROSTER_COPY.unnamed;
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await device.removeBrowser(browser.dk);
      onRemoved();
      onClose();
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : 'Failed.');
    }
  };
  return (
    <Dialog open role="alertdialog" size="sm" onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogHeader>
        <DialogTitle>Remove {name}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <DialogDescription className="text-foreground">{ROSTER_COPY.removeBody}</DialogDescription>
        <p className="font-mono text-xs text-muted-foreground">{browser.fingerprint}</p>
        {error !== null && <Alert variant="destructive">{error}</Alert>}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" disabled={busy} data-autofocus onClick={onClose}>
          Cancel
        </Button>
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
          {busy ? (
            <CircleNotchIcon className="animate-spin" aria-hidden="true" />
          ) : (
            <TrashIcon aria-hidden="true" />
          )}
          {busy ? 'Removing…' : `Remove ${name}`}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function ForgetBrowserDialog({
  device,
  last,
  onClose,
}: {
  device: Device;
  last: boolean;
  onClose: () => void;
}) {
  const { signOut } = useLem();
  const [busy, setBusy] = useState(false);
  const [kept, setKept] = useState(false);
  const forget = async () => {
    setBusy(true);
    const out = await device.forget();
    // Still listed while another browser stays: said here, before the page signs out.
    if (out === 'kept' && !last) {
      setBusy(false);
      setKept(true);
      return;
    }
    signOut();
  };
  return (
    <Dialog open role="alertdialog" size="sm" onOpenChange={(o) => !o && !busy && !kept && onClose()}>
      <DialogHeader>
        <DialogTitle>{ROSTER_COPY.forget}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <DialogDescription className="text-foreground">
          {kept ? ROSTER_COPY.forgetKept : last ? ROSTER_COPY.forgetLast : ROSTER_COPY.forgetBody}
        </DialogDescription>
      </DialogBody>
      <DialogFooter>
        {kept ? (
          <Button onClick={signOut}>
            <SignOutIcon aria-hidden="true" />
            Sign out
          </Button>
        ) : (
          <>
            <Button variant="outline" disabled={busy} data-autofocus onClick={onClose}>
              Cancel
            </Button>
            <Button variant="destructive" disabled={busy} onClick={() => void forget()}>
              {busy ? (
                <CircleNotchIcon className="animate-spin" aria-hidden="true" />
              ) : (
                <SignOutIcon aria-hidden="true" />
              )}
              {busy ? 'Forgetting…' : 'Sign out and forget'}
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}

export function noticeLine(n: RosterNotice): string {
  const at = n.at === null ? '' : ` ${since(n.at)}`;
  if (n.op === 'machine') return `${n.by} added the machine ${n.name ?? n.subject}${at}.`;
  const who = n.name === null ? n.subject : `${n.name} (${n.subject})`;
  return n.op === 'add'
    ? `${n.by} added the browser ${who}${at}.`
    : `${n.by} removed the browser ${who}${at}.`;
}

// Above every page: what another browser of the account changed since this one last looked, and
// this browser's own standing when it is not on the roster or the roster went two ways.
export function RosterBanner() {
  const { workspace } = useLem();
  const device = workspace.device ?? null;
  const { state, notices, reload } = useRoster(device);
  const [removing, setRemoving] = useState<RosterNotice | null>(null);
  const [forgetting, setForgetting] = useState(false);
  if (device === null) return null;

  if (state !== 'ok') {
    return (
      <Alert
        variant="destructive"
        icon={ShieldWarningIcon}
        className="mb-4 py-2"
        data-testid="roster-state"
        aria-label="This browser"
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <p className="min-w-48 flex-1">{ROSTER_COPY[state]}</p>
          {state !== 'fork' && (
            <Button size="xs" variant="outline" onClick={() => setForgetting(true)}>
              <SignOutIcon aria-hidden="true" />
              {ROSTER_COPY.forget}
            </Button>
          )}
        </div>
        {forgetting && (
          <ForgetBrowserDialog device={device} last={false} onClose={() => setForgetting(false)} />
        )}
      </Alert>
    );
  }
  if (notices.length === 0) return null;
  const seen = async (n: RosterNotice) => {
    await device.acknowledge(n.seq);
    reload();
  };
  return (
    <div className="mb-4 flex flex-col gap-2" data-testid="roster-notices">
      {notices.map((n) => (
        <Alert
          key={n.seq}
          variant="warning"
          icon={n.op === 'machine' ? HardDrivesIcon : BrowsersIcon}
          className="py-2"
          aria-label={
            n.op === 'machine' ? 'Machine added' : n.op === 'add' ? 'Browser added' : 'Browser removed'
          }
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <p className="min-w-48 flex-1">{noticeLine(n)}</p>
            <div className="flex shrink-0 gap-1.5">
              {n.removable && (
                <Button size="xs" variant="destructive-outline" onClick={() => setRemoving(n)}>
                  Remove
                </Button>
              )}
              <Button size="xs" variant="ghost" onClick={() => void seen(n)}>
                Got it
              </Button>
            </div>
          </div>
        </Alert>
      ))}
      {removing !== null && removing.op === 'machine' && (
        <RemoveMachineDialog
          machineId={removing.subject}
          alias={removing.name ?? removing.subject}
          onClose={() => setRemoving(null)}
        />
      )}
      {removing !== null && removing.op === 'add' && removing.subjectDk !== undefined && (
        <RemoveBrowserDialog
          device={device}
          browser={{ dk: removing.subjectDk, name: removing.name, fingerprint: removing.subject }}
          onClose={() => setRemoving(null)}
          onRemoved={() => void seen(removing)}
        />
      )}
    </div>
  );
}
