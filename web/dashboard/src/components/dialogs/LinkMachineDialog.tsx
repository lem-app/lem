// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, LinkIcon } from '@phosphor-icons/react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { CommandBox } from '@/components/brand';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { Device, MachinePin } from '@/device/device';
import { LINK_TEXT, LinkFlow, type LinkState } from '@/device/link';
import { useDialogs, type DialogProps } from './controller';

const noop = () => () => {};

// Undefined while this browser's pins are being read; null: never linked here.
export function usePin(given: Device | null | undefined, machineId: string): MachinePin | null | undefined {
  const device = given ?? null;
  return useSyncExternalStore(device === null ? noop : (fn) => device.subscribe(fn), () =>
    device === null ? null : device.pinNow(machineId),
  );
}

export function LinkMachineButton({ machineId, size = 'sm' }: { machineId: string; size?: 'sm' | 'xs' }) {
  const dialogs = useDialogs();
  return (
    <Button size={size} onClick={() => dialogs.open({ kind: 'link-machine', machineId })}>
      <LinkIcon aria-hidden="true" />
      Link this machine
    </Button>
  );
}

function useFlow(device: Device | null, round: number): LinkFlow | null {
  const { api } = useLem();
  const [flow, setFlow] = useState<LinkFlow | null>(null);
  useEffect(() => {
    if (device === null) return;
    const f = new LinkFlow(api, device);
    setFlow(f);
    void f.start();
    return () => f.stop();
  }, [api, device, round]);
  return flow;
}

const OPENING: LinkState = { s: 'opening' };

export function LinkMachineDialog({ request, close }: DialogProps<'link-machine'>) {
  const { workspace } = useLem();
  const device = workspace.device ?? null;
  const [round, setRound] = useState(0);
  const flow = useFlow(device, round);
  const state = useSyncExternalStore(flow === null ? noop : (fn) => flow.subscribe(fn), () =>
    flow === null ? OPENING : flow.snapshot,
  );
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void device?.identity().then(
      (id) => live && setFingerprint(id.fingerprint),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [device]);

  // Closing retries what waited for this machine: its panes connect now that it knows this browser.
  const done = () => {
    if (state.s === 'approve') workspace.linked(state.machineId);
    if (request.machineId !== undefined) workspace.linked(request.machineId);
    close();
  };
  const again = () => setRound((n) => n + 1);

  return (
    <Dialog open size="sm" onOpenChange={(o) => !o && done()}>
      <DialogHeader>
        <DialogTitle>Link this machine</DialogTitle>
        <DialogDescription>
          {state.s === 'approve'
            ? 'Almost done.'
            : 'Run this line in a terminal on the machine. It works once, for 10 minutes.'}
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        {device === null ? (
          <Alert variant="destructive">This page can&apos;t link machines.</Alert>
        ) : (
          <>
            {state.s === 'opening' && <Pending>Making a line…</Pending>}
            {state.s === 'waiting' && (
              <>
                <CommandBox command={state.command} />
                <Pending>Waiting for the machine…</Pending>
              </>
            )}
            {state.s === 'approve' && (
              <div className="flex flex-col gap-1 text-sm" role="status">
                <p>
                  <span className="text-muted-foreground">Machine: </span>
                  <span className="font-medium">{state.hostname}</span>
                </p>
                <p>In that terminal, check that it shows this browser as below, then answer yes.</p>
              </div>
            )}
            {state.s === 'expired' && <Alert role="status">This line expired.</Alert>}
            {state.s === 'bad' && <Alert variant="destructive">{LINK_TEXT.bad}</Alert>}
            {state.s === 'failed' && <Alert variant="destructive">{state.text}</Alert>}
            <p className="text-sm" data-testid="this-browser">
              <span className="text-muted-foreground">This browser: </span>
              <span className="font-medium">{device.name}</span>
              {fingerprint !== null && (
                <>
                  {' · '}
                  <span className="font-mono">{fingerprint}</span>
                </>
              )}
            </p>
          </>
        )}
      </DialogBody>
      <DialogFooter>
        {(state.s === 'expired' || state.s === 'bad' || state.s === 'failed') && (
          <Button variant="outline" onClick={again}>
            New line
          </Button>
        )}
        <Button variant={state.s === 'approve' ? 'default' : 'outline'} onClick={done}>
          {state.s === 'approve' ? 'Done' : 'Close'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function Pending({ children }: { children: string }) {
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
      <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
      {children}
    </p>
  );
}
