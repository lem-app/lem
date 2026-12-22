// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CheckIcon, CircleNotchIcon, KeyIcon } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { stepUpUrl } from '@/api/client';
import { useLem, useLock } from '@/app-context';
import { CommandBox, Dot } from '@/components/brand';
import { UnlockCard } from '@/components/lock/UnlockCard';
import { Unverified, useUnverified } from '@/components/lock/VerifyMachine';
import { Button } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { browserName } from '@/machine/codec';
import { ENROL_TEXT, EnrolFlow, type EnrolState } from '@/machine/link';
import { useInventory } from '@/lib/inventory';
import { machinePath, navigate } from '@/lib/router';
import { untold, UNTOLD } from '@/components/lock/standing';
import { STANDING_TEXT } from '@/lock/keeper';
import { useDialogs, type DialogProps } from './controller';

const noop = () => () => {};
const OPENING: EnrolState = { s: 'opening' };

export function Pending({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
      <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
      {children}
    </p>
  );
}

// One flow per round: a new round is a new line or link, the old one stopped.
export function useEnrolFlow(
  round: number,
  begin: (f: EnrolFlow) => Promise<void>,
): { flow: EnrolFlow | null; state: EnrolState } {
  const { api, lock, session } = useLem();
  const inv = useInventory();
  const [flow, setFlow] = useState<EnrolFlow | null>(null);
  const beginRef = useRef(begin);
  beginRef.current = begin;
  const user = session.user.id;
  const tenant = session.tenant.id;
  const name = useMemo(() => browserName(navigator.userAgent), []);
  useEffect(() => {
    const f = new EnrolFlow(api, name, { user, tenant }, lock);
    setFlow(f);
    void beginRef.current(f);
    return () => f.stop();
  }, [api, lock, name, round, user, tenant]);
  const listed = inv.machines;
  useEffect(() => {
    if (listed.state === 'loading') return;
    flow?.among(listed.state === 'ok' ? listed.value.filter((m) => m.status === 'active') : []);
  }, [flow, listed]);
  // Unlocked elsewhere on the page, or in another tab.
  const open = useLock().state === 'open';
  useEffect(() => {
    if (open) void flow?.resume();
  }, [flow, open]);
  const state = useSyncExternalStore(flow === null ? noop : (fn) => flow.subscribe(fn), () =>
    flow === null ? OPENING : flow.snapshot,
  );
  return { flow, state };
}

// Back from a step-up the dialog asked for: it opens again, with a new line.
export const ADD_MACHINE_RESUME = 'add=machine';

// True when another machine this account lists goes by the same name (case aside): the two then
// read the same, and the new one is told apart by its key. self: the new machine's id once it is
// added, so it does not match itself.
export function useSameName(hostname: string | null, self?: string): boolean {
  const inv = useInventory();
  if (hostname === null) return false;
  const name = hostname.toLowerCase();
  const listed =
    inv.machines.state === 'ok'
      ? inv.machines.value.filter((m) => m.machine_id !== self).map((m) => m.alias)
      : [];
  return listed.some((n) => n.toLowerCase() === name);
}

export function AddMachineResume() {
  const dialogs = useDialogs();
  useEffect(() => {
    if (location.search !== `?${ADD_MACHINE_RESUME}`) return;
    history.replaceState(history.state, '', location.pathname);
    dialogs.open({ kind: 'add-machine' });
  }, [dialogs]);
  return null;
}

export function AddMachineDialog({ close }: DialogProps<'add-machine'>) {
  const { cfg } = useLem();
  const inv = useInventory();
  const [round, setRound] = useState(0);
  const { flow, state } = useEnrolFlow(round, (f) => f.start(cfg.installCommand));
  const added = state.s === 'added';
  const sameName = useSameName(added ? state.hostname : null, added ? state.machineId : undefined);
  // The machine is in the account's list now.
  const reload = useRef(inv.reload);
  reload.current = inv.reload;
  useEffect(() => {
    if (added) void reload.current();
  }, [added]);
  const again = () => setRound((n) => n + 1);
  const retryable =
    state.s === 'expired' || state.s === 'bad' || state.s === 'failed' || state.s === 'claimed';

  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>Add machine</DialogTitle>
        <DialogDescription>
          {added
            ? 'Its terminals and apps open from here.'
            : 'Run this line in a terminal on the machine. It works once, for 10 minutes.'}
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="gap-4">
        <AddMachineBody state={state} sameName={sameName} onUnlocked={() => void flow?.resume()} />
      </DialogBody>
      <DialogFooter>
        {retryable && (
          <Button variant="outline" onClick={again}>
            New line
          </Button>
        )}
        {state.s === 'reauth' && (
          <Button asChild>
            <a href={stepUpUrl(`${location.pathname}?${ADD_MACHINE_RESUME}`)}>
              <KeyIcon aria-hidden="true" />
              Confirm it&apos;s you
            </a>
          </Button>
        )}
        {state.s === 'added' ? (
          <>
            <Button variant="outline" onClick={close}>
              Done
            </Button>
            <Button
              onClick={() => {
                close();
                navigate(machinePath(state.machineId));
              }}
            >
              Open machine
            </Button>
          </>
        ) : (
          <Button variant="outline" onClick={close}>
            Close
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}

function AddMachineBody({
  state,
  sameName,
  onUnlocked,
}: {
  state: EnrolState;
  sameName: boolean;
  onUnlocked: () => void;
}) {
  switch (state.s) {
    case 'opening':
      return (
        <div className="flex flex-col gap-3" aria-busy="true">
          <Skeleton className="h-11 rounded-lg" />
          <Pending>Making a line…</Pending>
        </div>
      );
    case 'waiting':
      return (
        <div className="flex flex-col gap-3">
          <CommandBox command={state.command} wrap />
          <p role="status" className="flex items-center gap-2.5 text-sm text-muted-foreground">
            <Dot tone="amber" pulse />
            Waiting for the machine…
          </p>
        </div>
      );
    case 'unlock':
      return <UnlockCard bare onUnlocked={onUnlocked} />;
    case 'confirm':
    case 'adding':
      return (
        <Pending>
          Adding <bdi>{state.hostname}</bdi>…
        </Pending>
      );
    case 'added':
      return (
        <>
          <Added hostname={state.hostname} fingerprint={sameName ? state.fingerprint : null} />
          <NewLocked machineId={state.machineId} />
        </>
      );
    case 'reauth':
      return (
        <Alert icon={KeyIcon} role="status">
          Adding a machine needs a recent sign-in.
        </Alert>
      );
    case 'claimed':
      return (
        <Alert variant="destructive">
          <bdi>{state.hostname}</bdi> was already added to Lem.
        </Alert>
      );
    case 'expired':
      return <Alert role="status">This line expired.</Alert>;
    case 'bad':
      return <Alert variant="destructive">{`${ENROL_TEXT.bad} Start again with a new line.`}</Alert>;
    case 'failed':
      return <Alert variant="destructive">{state.text}</Alert>;
  }
}

export const ASK_AGAIN_MS = 4_000;
export const SLOW_MS = 20_000;
export const NEW_TEXT = {
  waiting: 'Not locked yet: waiting for the machine to answer',
  slow: 'The machine has not answered. If its terminal shows an error, update Lem Engine on it and add it again.',
} as const;

// Under Lock, whether the new machine has it, by its own signed word. An engine from before Lock refuses
// what it was sent, which only its terminal shows.
export function NewLocked({ machineId }: { machineId: string }) {
  const { lock } = useLem();
  const view = useLock();
  const unverified = useUnverified();
  const [slow, setSlow] = useState(false);
  const on = view.state !== 'off' && !untold(view);
  const m = view.machines.get(machineId);
  // One that answers under another key counts as not reached.
  const answered = m !== undefined && (m.stands === 'key' || (m.reached && m.stands !== 'unknown'));
  useEffect(() => {
    if (!on || answered) return;
    // It has yet to start and connect: one question now would find nobody, and no other would follow.
    // Where it stands, if not with this browser, is in the view.
    // A call does not end while it is silent, so the next one does not wait for it.
    const ask = () => void lock.taken(machineId).catch(() => {});
    ask();
    const again = setInterval(ask, ASK_AGAIN_MS);
    const late = setTimeout(() => setSlow(true), SLOW_MS);
    return () => {
      clearInterval(again);
      clearTimeout(late);
    };
  }, [lock, machineId, on, answered]);
  if (!on && view.kept !== 'unreadable') return null;
  if (on && m?.stands === 'key') return <Unverified rows={unverified.filter((r) => r.id === machineId)} />;
  return (
    <p role="status" data-testid="new-locked" className="text-sm text-muted-foreground">
      {!on ? UNTOLD : answered ? STANDING_TEXT[m.stands] : slow ? NEW_TEXT.slow : NEW_TEXT.waiting}
    </p>
  );
}

export function Added({ hostname, fingerprint }: { hostname: string; fingerprint: string | null }) {
  return (
    <div role="status" className="flex items-center gap-3 rounded-lg border border-border bg-subtle p-3.5">
      <span
        aria-hidden="true"
        className="grid size-9 shrink-0 place-items-center rounded-full bg-green-600 text-white"
      >
        <CheckIcon className="size-4" weight="bold" />
      </span>
      <p className="min-w-0 text-sm">
        <bdi className="block truncate font-medium">{hostname}</bdi>
        {fingerprint !== null && (
          <span className="block font-mono text-xs" data-testid="added-fingerprint">
            {fingerprint}
          </span>
        )}
        <span className="text-muted-foreground">Added to your machines</span>
      </p>
    </div>
  );
}
