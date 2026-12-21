// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The account's browsers as the roster itself lists them: every name, time and fingerprint here
// comes from entries a browser of the account signed, never from the control plane's word. The
// control plane can hold a change back from this page; it cannot make one up or hide one this page
// holds, and a roster it shows that went another way is reported, not shown.

import { useCallback, useEffect, useState } from 'react';
import {
  ArrowClockwiseIcon,
  BrowsersIcon,
  CheckCircleIcon,
  CircleNotchIcon,
  ClockIcon,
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
import { stepUpUrl } from '@/api/client';
import {
  StepUpNeeded,
  type BrowserRow,
  type Device,
  type MachineConfirmation,
  type RemovalStatus,
  type RosterNotice,
  type RosterState,
} from '@/device/device';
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
    "This browser's keys are deleted. It is still listed on your account, and pop-out tabs it opened can still reach your machines, until you remove it from another browser's Settings.",
  forgetFailed: 'Not removed: your account did not take the change. Nothing was deleted. Try again.',
  removed: 'A browser of your account removed this one. It can no longer open your machines.',
  pending: 'Removal not yet confirmed on:',
  pendingBody:
    'A machine that is not reached stays unconfirmed, and the removed browser can still open it until it does.',
  retry: 'Try again',
  confirmed: 'Confirmed',
  waiting: 'Waiting',
  notReached: 'Not reached yet',
  other: 'On another roster',
  otherBody:
    'took a list of browsers your account never wrote, and may still let the removed browser in. Run lem approve --replace on it.',
  removing: 'Telling your machines',
  forgotten: 'This browser is removed from your account.',
  fork: 'Roster conflict: your browsers were shown different lists of browsers. This browser changes neither.',
  gap: "This browser's list of browsers is too old to check against your account's.",
  foreign:
    "Your account's list of browsers does not continue this browser's, so this browser takes nothing from it and changes neither.",
  restore: 'Restore your list of browsers',
  restoring: 'Restoring',
  restoreFailed: 'Not restored. Try again.',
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

// The latest removal and which machines confirmed it, read again whenever the device changes: a
// machine's signed head arriving is such a change.
export function useRemoval(device: Device | null): RemovalStatus | null {
  const [st, setSt] = useState<RemovalStatus | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => device?.subscribe(() => setTick((n) => n + 1)), [device]);
  useEffect(() => {
    if (device === null) return;
    let live = true;
    void device.removal().then(
      (r) => live && setSt(r),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [device, tick]);
  return st;
}

// How long a machine is shown as waiting before it is shown as not reached.
const REACH_MS = 5_000;

// One machine's standing on a removal: a status, never a control.
function MachineStatus({ m, waiting }: { m: MachineConfirmation; waiting: boolean }) {
  const [Icon, text, tone] = m.confirmed
    ? [CheckCircleIcon, ROSTER_COPY.confirmed, 'text-green-700']
    : m.other
      ? [ShieldWarningIcon, ROSTER_COPY.other, 'text-destructive']
      : waiting
        ? [CircleNotchIcon, ROSTER_COPY.waiting, 'text-muted-foreground']
        : [ClockIcon, ROSTER_COPY.notReached, 'text-muted-foreground'];
  return (
    <li
      className="flex min-w-0 items-center justify-between gap-3 py-2 text-sm"
      data-testid="removal-machine"
    >
      <bdi className="min-w-0 truncate font-medium">{m.hostname}</bdi>
      <span
        className={cn('flex shrink-0 items-center gap-1.5 text-xs', tone)}
        data-testid="removal-machine-status"
      >
        <Icon
          aria-hidden="true"
          className={cn('size-3.5', !m.confirmed && !m.other && waiting && 'animate-spin')}
        />
        {text}
      </span>
    </li>
  );
}

// Settings: a removal some machine has not confirmed stays in view, with the one way to ask again.
export function RemovalPending({ device }: { device: Device }) {
  const st = useRemoval(device);
  const [busy, setBusy] = useState(false);
  const left = st?.machines.filter((m) => !m.confirmed) ?? [];
  if (st === null || left.length === 0) return null;
  const retry = async () => {
    setBusy(true);
    await device.deliverRemoval().catch(() => {});
    setBusy(false);
  };
  return (
    <div
      role="status"
      data-testid="removal-pending"
      className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-2.5 border-t border-border px-5 py-3.5 text-sm sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:items-center"
    >
      <span
        aria-hidden="true"
        className="grid size-9 place-items-center rounded-lg border border-amber-300 bg-amber-50 text-amber-600"
      >
        <ClockIcon className="size-4" />
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="font-medium break-words">
          {ROSTER_COPY.pending}{' '}
          {left.map((m, i) => (
            <span key={m.machineId}>
              {i > 0 && ', '}
              <bdi>{m.hostname}</bdi>
            </span>
          ))}
        </p>
        <p className="text-xs text-muted-foreground">{ROSTER_COPY.pendingBody}</p>
        <OtherRoster machines={left} />
      </div>
      <Button
        variant="outline"
        size="sm"
        className="col-start-2 justify-self-start sm:col-start-3"
        disabled={busy}
        onClick={() => void retry()}
      >
        {busy ? (
          <CircleNotchIcon className="animate-spin" aria-hidden="true" />
        ) : (
          <ArrowClockwiseIcon aria-hidden="true" />
        )}
        {ROSTER_COPY.retry}
      </Button>
    </div>
  );
}

// Each machine whose signed head is on a roster the account's browsers never wrote, and the one
// thing that fixes it: re-approving on that machine pins the roster again from a browser's.
function OtherRoster({ machines }: { machines: MachineConfirmation[] }) {
  const other = machines.filter((m) => m.other);
  if (other.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 text-xs text-destructive" data-testid="removal-other">
      {other.map((m) => (
        <li key={m.machineId} className="break-words">
          <bdi className="font-medium">{m.hostname}</bdi> {ROSTER_COPY.otherBody}
        </li>
      ))}
    </ul>
  );
}

const isPhone = (name: string | null) => /iPhone|iPad|Android/i.test(name ?? '');

function Added({ b }: { b: BrowserRow }) {
  if (b.addedAt === null) return null;
  return (
    <>
      {' · '}Added {since(b.addedAt)}
      {b.addedBy !== null && (
        <>
          {' '}
          by <bdi>{b.addedBy}</bdi>
        </>
      )}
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
                  <bdi className="font-medium break-words" data-testid="browser-name">
                    {name}
                  </bdi>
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
      <RemovalPending device={device} />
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
  const [done, setDone] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const st = useRemoval(done === null ? null : device);
  const waiting = useWaiting(done);
  const name = browser.name ?? ROSTER_COPY.unnamed;
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await device.removeBrowser(browser.dk);
      onRemoved();
      if ((await device.allPins()).size === 0) {
        onClose();
        return;
      }
      setBusy(false);
      setDone(Date.now());
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : 'Failed.');
    }
  };
  if (done !== null) {
    const machines = st?.machines ?? [];
    const left = machines.some((m) => !m.confirmed);
    return (
      <Dialog open role="alertdialog" size="sm" onOpenChange={(o) => !o && onClose()}>
        <DialogHeader>
          <DialogTitle>
            <bdi>{name}</bdi> removed
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription className="text-foreground">{ROSTER_COPY.removing}</DialogDescription>
          <ul className="divide-y divide-border" aria-label="Machines" data-testid="removal-machines">
            {machines.map((m) => (
              <MachineStatus key={m.machineId} m={m} waiting={waiting} />
            ))}
          </ul>
          {left && !waiting && <p className="text-xs text-muted-foreground">{ROSTER_COPY.pendingBody}</p>}
          <OtherRoster machines={machines} />
        </DialogBody>
        <DialogFooter>
          <Button data-autofocus onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </Dialog>
    );
  }
  return (
    <Dialog open role="alertdialog" size="sm" onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogHeader>
        <DialogTitle>
          Remove <bdi>{name}</bdi>
        </DialogTitle>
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

// True from since until REACH_MS after it: a machine not confirmed yet is shown as waiting, then as
// not reached.
function useWaiting(since: number | null): boolean {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === null) return;
    const left = since + REACH_MS - Date.now();
    if (left <= 0) return;
    const t = setTimeout(() => setNow(Date.now()), left);
    return () => clearTimeout(t);
  }, [since]);
  return since !== null && now < since + REACH_MS;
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
  const [failed, setFailed] = useState(false);
  const [left, setLeft] = useState<MachineConfirmation[] | null>(null);
  const forget = async () => {
    setBusy(true);
    setFailed(false);
    const { out, machines } = await device.forget().catch(() => ({
      out: 'failed' as const,
      machines: [],
    }));
    if (out === 'failed') {
      setBusy(false);
      setFailed(true);
      return;
    }
    // Still listed while another browser stays: said here, before the page signs out.
    if (out === 'kept' && !last) {
      setBusy(false);
      setKept(true);
      return;
    }
    // Machines that did not confirm in time are said here too: the keys are gone already, and the
    // other browsers of the account keep showing them until each confirms.
    if (machines.some((m) => !m.confirmed)) {
      setBusy(false);
      setLeft(machines);
      return;
    }
    signOut();
  };
  const after = kept || left !== null;
  return (
    <Dialog open role="alertdialog" size="sm" onOpenChange={(o) => !o && !busy && !after && onClose()}>
      <DialogHeader>
        <DialogTitle>{ROSTER_COPY.forget}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <DialogDescription className="text-foreground">
          {kept
            ? ROSTER_COPY.forgetKept
            : left !== null
              ? ROSTER_COPY.forgotten
              : last
                ? ROSTER_COPY.forgetLast
                : ROSTER_COPY.forgetBody}
        </DialogDescription>
        {left !== null && (
          <>
            <ul className="divide-y divide-border" aria-label="Machines" data-testid="removal-machines">
              {left.map((m) => (
                <MachineStatus key={m.machineId} m={m} waiting={false} />
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">{ROSTER_COPY.pendingBody}</p>
          </>
        )}
        {failed && <Alert variant="destructive">{ROSTER_COPY.forgetFailed}</Alert>}
      </DialogBody>
      <DialogFooter>
        {after ? (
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

// Each name is isolated: a member names browsers and machines, and a name written right to left
// must not reorder the words around it.
export function NoticeLine({ n }: { n: RosterNotice }) {
  const at = n.at === null ? '' : ` ${since(n.at)}`;
  const by = <bdi>{n.by}</bdi>;
  if (n.op === 'machine')
    return (
      <>
        {by} added the machine <bdi>{n.name ?? n.subject}</bdi>
        {at}.
      </>
    );
  const who =
    n.name === null ? (
      <bdi>{n.subject}</bdi>
    ) : (
      <>
        <bdi>{n.name}</bdi> ({n.subject})
      </>
    );
  return (
    <>
      {by} {n.op === 'add' ? 'added' : 'removed'} the browser {who}
      {at}.
    </>
  );
}

// Set before the fresh sign-in a restore asks for, so the restore goes on when the page is back
// and only then: a link cannot start one.
const RESTORE_MARK = 'lem.roster.restore';

// The one action of a browser whose account list is not its own: put its own back. Shown only to a
// browser that holds something of the account's; a fresh sign-in first, then the write.
function RestoreRoster({ device }: { device: Device }) {
  const [can, setCan] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const run = useCallback(async () => {
    setBusy(true);
    setFailed(false);
    try {
      await device.restore();
    } catch (e) {
      if (e instanceof StepUpNeeded) {
        sessionStorage.setItem(RESTORE_MARK, '1');
        location.assign(stepUpUrl(location.pathname + location.search));
        return;
      }
      setFailed(true);
    }
    setBusy(false);
  }, [device]);
  useEffect(() => {
    let live = true;
    void device.canRestore().then((ok) => {
      if (!live) return;
      setCan(ok);
      if (ok && sessionStorage.getItem(RESTORE_MARK) !== null) {
        sessionStorage.removeItem(RESTORE_MARK);
        void run();
      }
    });
    return () => {
      live = false;
    };
  }, [device, run]);
  if (!can) return null;
  return (
    <>
      {failed && <p role="status">{ROSTER_COPY.restoreFailed}</p>}
      <Button size="xs" variant="outline" disabled={busy} onClick={() => void run()}>
        {busy ? (
          <CircleNotchIcon className="animate-spin" aria-hidden="true" />
        ) : (
          <ArrowClockwiseIcon aria-hidden="true" />
        )}
        {busy ? ROSTER_COPY.restoring : ROSTER_COPY.restore}
      </Button>
    </>
  );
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
          {state === 'foreign' && <RestoreRoster device={device} />}
          {/* Forgetting deletes nothing while the account's list cannot be read as this
              browser's: offered only to a browser removed. */}
          {state === 'removed' && (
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
  const seen = async (n: RosterNotice) => {
    await device.acknowledge(n.seq);
    reload();
  };
  // The removal's dialog outlives its notice: the notice is seen once the browser is removed, and
  // the dialog then shows each machine's answer.
  const dialogs = (
    <>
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
    </>
  );
  // One place in the tree whether or not a notice is left, so the dialog keeps its state.
  return (
    <>
      {notices.length > 0 && (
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
                <p className="min-w-48 flex-1">
                  <NoticeLine n={n} />
                </p>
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
        </div>
      )}
      {dialogs}
    </>
  );
}
