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

/**
 * One terminal or app (docs/design/dashboard-workspace.md §3): what it is,
 * its state and machine, Open, Rename (the rename dialog, RenameDialog.tsx,
 * takes this one's place), and Stop terminal / Delete app. Stopping or
 * deleting asks first, inside the dialog: an alertdialog named "Stop
 * <label>" / "Delete <label>" with that button and Cancel (Cancel has the
 * focus; Escape cancels). Done, the machine's list is read again and the
 * dialog closes; a refusal shows here. While the machine is not up, Stop
 * and Delete are disabled and say why.
 */

import {
  CircleNotchIcon,
  PencilSimpleIcon,
  ShareNetworkIcon,
  StopCircleIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { appDelete, terminalStop } from '@/api/operations';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { Dot } from '@/components/brand';
import { MachineStatus } from '@/components/MachineRows';
import { loopback } from '@/components/ResourceCard';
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
import { engineUpdateWay, newerEngineNeeded } from '@/lib/engine-features';
import { useInventory } from '@/lib/inventory';
import { canOpen, openInWorkspace } from '@/lib/open-resource';
import { machineUp, resourceStatus } from '@/lib/resource-status';
import { useAppSharing, useSharing } from '@/lib/share-store';
import { granteeName } from '@/lib/sharing';
import { OwnTabButton } from '@/components/own-tab/OwnTab';
import { Text } from '@/components/sharing/bits';
import { useDialogs, type DialogProps } from './controller';
import { useOperate } from './operate';
import { useLive } from './use-live';

function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-x-1.5">{children}</dd>
    </>
  );
}

/** The state, by the one rule (lib/resource-status.ts): for an offline
 * machine, "Machine offline" and what it last reported. */
function State({ machine, item }: { machine: MachineSummary; item: InventoryItem }) {
  const status = resourceStatus(machine, item);
  return (
    <Row term="State">
      <Dot tone={status.tone} pulse={status.pulse} />
      <span className="first-letter:uppercase">{status.text}</span>
      {'state' in item && item.exit_code !== undefined && (
        <span className="text-muted-foreground">· exit code {item.exit_code}</span>
      )}
      {status.detail !== undefined && (
        <span className="basis-full text-muted-foreground first-letter:uppercase">{status.detail}</span>
      )}
    </Row>
  );
}

function Details({ machine, item }: { machine: MachineSummary; item: InventoryItem }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2.5 text-sm">
      {'state' in item ? (
        <>
          <Row term="Type">Terminal session</Row>
          <State machine={machine} item={item} />
        </>
      ) : (
        <>
          <Row term="Type">Web app</Row>
          <State machine={machine} item={item} />
          <Row term="Address">
            <code className="font-mono text-[13px]">{loopback(item)}</code>
          </Row>
        </>
      )}
      <Row term="Machine">
        <span className="truncate font-medium">{machine.alias}</span>
        <MachineStatus m={machine} />
      </Row>
    </dl>
  );
}

/** A terminal on an engine known to be older than touch scrollback needs
 * (lib/engine-features.ts): what to run (engineUpdateWay). Nothing when it
 * cannot tell. */
function TouchScrollbackHint({ machine }: { machine: MachineSummary }) {
  const { cfg } = useLem();
  const need = newerEngineNeeded('touchScrollback', machine.engine_version);
  if (need === null || machine.status === 'revoked') return null;
  const way = engineUpdateWay(machine.engine_version, cfg.installCommand);
  const code = (c: string) => <code className="font-mono text-[12px] break-all">{c}</code>;
  return (
    <p className="text-xs text-muted-foreground" data-testid="engine-hint">
      Scrolling back with touch at the prompt needs Lem Engine {need} or newer.{' '}
      {way.by === 'lem-update' ? (
        <>
          Run {code(way.command)} on {machine.alias}.
        </>
      ) : way.command !== null ? (
        <>
          Run the Lem installer on {machine.alias}: {code(way.command)}
        </>
      ) : (
        <>Run the Lem installer again on {machine.alias}.</>
      )}
    </p>
  );
}

type Step = 'details' | 'confirm' | 'busy';

export function ResourceDialog({ request, close }: DialogProps<'resource'>) {
  const { workspace } = useLem();
  const inv = useInventory();
  const dialogs = useDialogs();
  const operate = useOperate();
  const live = useLive();
  const { state: sharingState, owned } = useSharing();
  const sharing = sharingState === 'on';
  const [step, setStep] = useState<Step>('details');
  const [error, setError] = useState<string | null>(null);
  // What was shown while it is stopped or deleted: the list read after
  // drops it before the dialog closes.
  const [held, setHeld] = useState<InventoryItem | undefined>(undefined);
  const askButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const focusAsk = useRef(false);
  const questionId = useId();

  const { machineId, ref } = request;
  const machine = inv.machine(machineId);
  const list = inv.resources[machineId];
  const found =
    list?.state === 'ok'
      ? list.value.resources.find((x) => x.ref.kind === ref.kind && x.ref.id === ref.id)
      : undefined;
  const item = step === 'busy' ? (held ?? found) : found;
  const terminal = ref.kind === 'terminal';
  const appsOn = useAppSharing();
  const sharedWith =
    owned.state === 'ok'
      ? owned.value.filter((x) => x.state === 'active' && x.machine_id === machineId && x.resource === ref.id)
      : [];
  const noun = terminal ? 'terminal' : 'app';

  useEffect(() => {
    if (step === 'confirm') cancelButton.current?.focus();
    else if (step === 'details' && focusAsk.current) {
      focusAsk.current = false;
      askButton.current?.focus();
    }
  }, [step]);

  const cancel = () => {
    focusAsk.current = true;
    setStep('details');
  };

  const confirm = async (m: MachineSummary, it: InventoryItem) => {
    setHeld(it);
    setStep('busy');
    setError(null);
    const out = await operate(m.machine_id, terminal ? terminalStop(it.ref.id) : appDelete(it.ref.id));
    if (!live.current) return;
    if (out.ok) {
      close();
      return;
    }
    setError(out.message);
    focusAsk.current = true;
    setStep('details');
  };

  const removed = inv.machines.state === 'ok' && (machine === undefined || machine.status === 'revoked');
  const loading = inv.machines.state === 'loading' || list === undefined || list.state === 'loading';

  let body: ReactNode;
  if (item !== undefined && machine !== undefined)
    body = (
      <>
        <Details machine={machine} item={item} />
        {'state' in item && <TouchScrollbackHint machine={machine} />}
      </>
    );
  else if (inv.machines.state === 'error') body = <Alert variant="destructive">{inv.machines.message}</Alert>;
  else if (removed) body = <p className="text-sm text-muted-foreground">Its machine was removed.</p>;
  else if (list?.state === 'error')
    body = (
      <Alert variant="destructive">
        <p>{list.message}</p>
        <Button
          size="xs"
          variant="destructive-outline"
          className="mt-2"
          onClick={() => void inv.reloadMachine(machineId)}
        >
          Try again
        </Button>
      </Alert>
    );
  else if (loading)
    body = (
      <div className="flex flex-col gap-2.5" role="status" aria-label="Loading">
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-5 w-1/2" />
        <Skeleton className="h-5 w-3/5" />
      </div>
    );
  else
    body = (
      <p className="text-sm text-muted-foreground">
        This {noun} is no longer on {machine?.alias ?? 'its machine'}.
      </p>
    );

  const ready = item !== undefined && machine !== undefined;
  const label = item?.label ?? (terminal ? 'Terminal' : 'App');
  const name = `${terminal ? 'Stop' : 'Delete'} ${label}`;
  // Stop and Delete need the machine: while it is not up they are disabled,
  // with the reason, and the question cannot be asked (a machine that goes
  // offline meanwhile takes the question away; one already sent stays).
  const up = machine !== undefined && machineUp(machine);
  const canAct = ready && up && (!('state' in item) || item.state === 'running');
  const asking = step === 'busy' || (step === 'confirm' && canAct);
  const waitId = `${questionId}-wait`;
  useEffect(() => {
    if (step === 'confirm' && !canAct) setStep('details');
  }, [step, canAct]);

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) close();
      }}
    >
      <DialogHeader>
        <DialogTitle className="truncate">{label}</DialogTitle>
        <DialogDescription>
          {machine?.alias ?? machineId} · {terminal ? 'Terminal' : 'Web app'}
        </DialogDescription>
      </DialogHeader>
      <DialogBody className={ready && !asking ? undefined : 'pb-5'}>
        {body}
        {error !== null && <Alert variant="destructive">{error}</Alert>}
        {ready && !asking && !up && (
          <p id={waitId} className="text-xs text-muted-foreground">
            {terminal
              ? 'The machine is offline: you can stop this terminal once it is back.'
              : 'The machine is offline: you can delete this app once it is back.'}
          </p>
        )}
        {ready && asking && (
          <Alert
            variant="destructive"
            icon={terminal ? StopCircleIcon : TrashIcon}
            role="alertdialog"
            aria-label={name}
            aria-describedby={questionId}
            onKeyDown={(e) => {
              // Escape leaves the question, not the dialog.
              if (e.key !== 'Escape') return;
              e.preventDefault();
              e.stopPropagation();
              if (step === 'confirm') cancel();
            }}
          >
            <p className="font-medium">
              {terminal ? 'Stop the terminal' : 'Delete the app'} <strong>{item.label}</strong>?
            </p>
            <p id={questionId} className="mt-1">
              {'state' in item ? (
                <>
                  The programs running in it end and its open tabs close. This cannot be undone.
                  {sharedWith.length > 0 && (
                    <span className="mt-1 block font-medium" data-testid="stop-ends-sharing">
                      {sharedWith.length === 1 && sharedWith[0] !== undefined ? (
                        <>
                          Stopping it also ends sharing with <Text value={granteeName(sharedWith[0])} />.
                        </>
                      ) : (
                        `Stopping it also ends sharing with ${sharedWith.length} people.`
                      )}
                    </span>
                  )}
                </>
              ) : (
                <>
                  It is no longer connected and its open tabs close. The program on port {item.upstream.port}{' '}
                  keeps running, and you can connect it again.
                  {sharedWith.length > 0 && (
                    <span className="mt-1 block font-medium" data-testid="stop-ends-sharing">
                      {sharedWith.length === 1 && sharedWith[0] !== undefined ? (
                        <>
                          Deleting it also ends sharing with <Text value={granteeName(sharedWith[0])} />.
                        </>
                      ) : (
                        `Deleting it also ends sharing with ${sharedWith.length} people.`
                      )}
                    </span>
                  )}
                </>
              )}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="destructive"
                disabled={step === 'busy'}
                onClick={() => void confirm(machine, item)}
              >
                {step === 'busy' && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
                {step === 'busy' ? (terminal ? 'Stopping…' : 'Deleting…') : name}
              </Button>
              <Button
                ref={cancelButton}
                size="sm"
                variant="outline"
                disabled={step === 'busy'}
                onClick={cancel}
              >
                Cancel
              </Button>
            </div>
          </Alert>
        )}
      </DialogBody>
      {ready && !asking && (
        // Wraps: with own tabs on, five buttons are wider than the dialog,
        // and its overflow clipped Delete app (found by e2e, build step 6).
        <DialogFooter className="sm:flex-wrap">
          <Button
            ref={askButton}
            variant="destructive-outline"
            className="sm:mr-auto"
            disabled={!canAct}
            aria-describedby={up ? undefined : waitId}
            onClick={() => {
              if (!canAct) return;
              setError(null);
              setStep('confirm');
            }}
          >
            {terminal ? <StopCircleIcon aria-hidden="true" /> : <TrashIcon aria-hidden="true" />}
            {terminal ? 'Stop terminal' : 'Delete app'}
          </Button>
          <Button
            variant="outline"
            onClick={() => dialogs.open({ kind: 'rename', machineId: machine.machine_id, ref: item.ref })}
          >
            <PencilSimpleIcon aria-hidden="true" />
            Rename
          </Button>
          {(terminal ? sharing : appsOn) && (
            <Button
              variant="outline"
              onClick={() =>
                dialogs.open({ kind: 'share', machineId: machine.machine_id, resourceId: item.ref.id })
              }
            >
              <ShareNetworkIcon aria-hidden="true" />
              Share…
            </Button>
          )}
          <OwnTabButton machineId={machine.machine_id} resource={item.ref} onOpened={close} />
          <Button
            disabled={!canOpen(machine, item)}
            data-autofocus
            onClick={() => {
              close();
              void openInWorkspace(workspace, machine, item);
            }}
          >
            Open
          </Button>
        </DialogFooter>
      )}
    </Dialog>
  );
}
