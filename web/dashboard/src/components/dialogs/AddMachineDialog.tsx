// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CheckIcon, KeyIcon, ShieldWarningIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { stepUpUrl } from '@/api/client';
import { useLem } from '@/app-context';
import { CommandBox, Dot, MacNote } from '@/components/brand';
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
import type { Device } from '@/device/device';
import { ENROL_TEXT, EnrolFlow, LINK_TEXT, type EnrolState } from '@/device/link';
import { useInventory } from '@/lib/inventory';
import { machinePath, navigate } from '@/lib/router';
import { useDialogs, type DialogProps } from './controller';
import { Pending } from './LinkMachineDialog';

const noop = () => () => {};
const OPENING: EnrolState = { s: 'opening' };

// One flow per round: a new round is a new line or link, the old one stopped.
export function useEnrolFlow(
  device: Device | null,
  round: number,
  begin: (f: EnrolFlow) => Promise<void>,
): { flow: EnrolFlow | null; state: EnrolState } {
  const { api, session } = useLem();
  const [flow, setFlow] = useState<EnrolFlow | null>(null);
  const beginRef = useRef(begin);
  beginRef.current = begin;
  const user = session.user.id;
  const tenant = session.tenant.id;
  useEffect(() => {
    if (device === null) return;
    const f = new EnrolFlow(api, device, { user, tenant });
    setFlow(f);
    void beginRef.current(f);
    return () => f.stop();
  }, [api, device, round, user, tenant]);
  const state = useSyncExternalStore(flow === null ? noop : (fn) => flow.subscribe(fn), () =>
    flow === null ? OPENING : flow.snapshot,
  );
  return { flow, state };
}

// Back from a step-up the dialog asked for: it opens again, with a new line.
export const ADD_MACHINE_RESUME = 'add=machine';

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
  const { cfg, workspace } = useLem();
  const inv = useInventory();
  const device = workspace.device ?? null;
  const [round, setRound] = useState(0);
  const { state } = useEnrolFlow(device, round, (f) => f.start(cfg.installCommand));
  const added = state.s === 'added';
  // The machine is in the account's list now.
  const reload = useRef(inv.reload);
  reload.current = inv.reload;
  useEffect(() => {
    if (added) void reload.current();
  }, [added]);
  const again = () => setRound((n) => n + 1);
  const retryable =
    state.s === 'expired' ||
    state.s === 'bad' ||
    state.s === 'failed' ||
    state.s === 'claimed' ||
    state.s === 'refused';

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
        {device === null ? (
          <Alert variant="destructive">This page can&apos;t add machines.</Alert>
        ) : (
          <AddMachineBody state={state} install={cfg.installCommand !== null} />
        )}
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

function AddMachineBody({ state, install }: { state: EnrolState; install: boolean }) {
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
          {install && <MacNote />}
          <p role="status" className="flex items-center gap-2.5 text-sm text-muted-foreground">
            <Dot tone="amber" pulse />
            Waiting for the machine…
          </p>
        </div>
      );
    case 'confirm':
    case 'adding':
      return <Pending>{`Adding ${state.hostname}…`}</Pending>;
    case 'added':
      return <Added hostname={state.hostname} />;
    case 'reauth':
      return (
        <Alert icon={KeyIcon} role="status">
          Adding a machine needs a recent sign-in.
        </Alert>
      );
    case 'unlinked':
      return (
        <Alert variant="warning" icon={ShieldWarningIcon} role="status">
          <p className="font-medium">{ENROL_TEXT.unlinked}</p>
          <p>Add the machine from a browser you use with Lem.</p>
        </Alert>
      );
    case 'claimed':
      return <Alert variant="destructive">{`${state.hostname} was already added to Lem.`}</Alert>;
    case 'refused':
      return (
        <Alert variant="destructive" data-testid="link-refused">
          <p>{LINK_TEXT.taken}</p>
          <p>
            {state.hostname}: <span className="font-mono">{state.fingerprint}</span>
          </p>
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

export function Added({ hostname }: { hostname: string }) {
  return (
    <div role="status" className="flex items-center gap-3 rounded-lg border border-border bg-subtle p-3.5">
      <span
        aria-hidden="true"
        className="grid size-9 shrink-0 place-items-center rounded-full bg-green-600 text-white"
      >
        <CheckIcon className="size-4" weight="bold" />
      </span>
      <p className="min-w-0 text-sm">
        <span className="block truncate font-medium">{hostname}</span>
        <span className="text-muted-foreground">Added to your machines</span>
      </p>
    </div>
  );
}
