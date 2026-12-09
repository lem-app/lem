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
 * A machine's page (/machines/:id; docs/design/dashboard-workspace.md §2):
 * its alias (Rename, by the rename dialog) and state, its apps and
 * terminals as cards (each one's More
 * opens the resource dialog, where it is stopped or deleted), and, at the
 * bottom, Remove machine, confirmed in an alertdialog named "Remove
 * <alias>".
 */

import {
  ArrowCircleUpIcon,
  ArrowLeftIcon,
  ArrowsClockwiseIcon,
  CircleNotchIcon,
  PencilSimpleIcon,
  PlusIcon,
  ProhibitIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { AppItem, InventoryItem, TerminalItem } from '@/api/types';
import { useLem } from '@/app-context';
import { CommandBox, PageHeader } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { useListNotice } from '@/components/dialogs/operate';
import { EngineVersion, MachineStatus } from '@/components/MachineRows';
import { CardsLoading, ResourceList } from '@/components/pages/ResourceList';
import { Section } from '@/components/pages/Section';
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
import { Separator } from '@/components/ui/separator';
import { engineUpdateWay, type EngineUpdateWay } from '@/lib/engine-features';
import { engineStanding, engineVersionText } from '@/lib/engine-version';
import { useInventory } from '@/lib/inventory';
import { stopped } from '@/lib/resource-status';
import { navigate } from '@/lib/router';
import { ProgramCopySetting } from './ProgramCopySetting';

const isTerminal = (r: InventoryItem): r is TerminalItem => r.ref.kind === 'terminal';
const isApp = (r: InventoryItem): r is AppItem => r.ref.kind === 'app';

/**
 * Removing a machine is final (ADR-0002 §11): the question names it, and
 * says so. A live session suffices (ADR-0007 §3.3): containment stays one
 * click away.
 */
function RemoveMachineDialog({
  machineId,
  alias,
  onClose,
}: {
  machineId: string;
  alias: string;
  onClose: () => void;
}) {
  const { api } = useLem();
  const inv = useInventory();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function remove(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.revokeMachine(machineId);
      onClose();
      void inv.reload();
      navigate('/machines');
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : 'Failed.');
    }
  }
  return (
    <Dialog open role="alertdialog" size="sm" onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogHeader>
        <DialogTitle>Remove {alias}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <DialogDescription className="text-foreground">
          Its open terminals and apps close now, its engine stops, and this cannot be undone: to use it again
          it must enroll as a new machine.
        </DialogDescription>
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
          {busy ? 'Removing…' : `Remove ${alias}`}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * The machine's engine is older than the latest release: how its owner
 * updates it (lib/engine-features.ts, engineUpdateWay: lem update, or for
 * an engine from before v0.1.4 the installer). Only an instruction: Lem
 * never updates an engine itself, and the control plane cannot ask one to
 * (ADR-0005 §8.5).
 */
function EngineUpdate({
  alias,
  from,
  to,
  way,
}: {
  alias: string;
  from: string;
  to: string;
  way: EngineUpdateWay;
}) {
  return (
    <Alert icon={ArrowCircleUpIcon} role="region" aria-label="Engine update">
      <p className="font-medium">Update available: Lem Engine {to}</p>
      {way.by === 'lem-update' ? (
        <>
          <p className="mt-0.5 text-secondary-foreground">
            {alias} runs Lem Engine {from}. To update it, run this in a terminal on {alias}:
          </p>
          <CommandBox command={way.command} className="mt-2 sm:max-w-sm" />
        </>
      ) : way.command !== null ? (
        <>
          <p className="mt-0.5 text-secondary-foreground">
            {alias} runs Lem Engine {from}, which lem update cannot update to it. Run the Lem installer again
            instead, in a terminal on {alias}:
          </p>
          <CommandBox command={way.command} className="mt-2" />
        </>
      ) : (
        <p className="mt-0.5 text-secondary-foreground">
          {alias} runs Lem Engine {from}, which lem update cannot update to it. Run the Lem installer again
          instead, on {alias}, as when it was installed.
        </p>
      )}
    </Alert>
  );
}

export function MachineView({ machineId }: { machineId: string }) {
  const { workspace, session, cfg } = useLem();
  const inv = useInventory();
  const dialogs = useDialogs();
  const res = inv.resources[machineId];
  const [removing, setRemoving] = useState(false);
  const { notice, clear } = useListNotice(machineId);
  const waiting = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.waiting);

  const machine = inv.machine(machineId);
  const alias = machine?.alias ?? machineId;
  const revoked = machine?.status === 'revoked';
  // Not in the list: perhaps enrolled since it was read. It is read once
  // more before the page says there is no such machine.
  const [lookedUp, setLookedUp] = useState(false);
  const listed = inv.machines.state === 'ok';
  const { reload } = inv;
  useEffect(() => {
    if (!listed || machine !== undefined || lookedUp) return;
    let live = true;
    void reload().finally(() => live && setLookedUp(true));
    return () => {
      live = false;
    };
  }, [listed, machine, lookedUp, reload]);
  const unknown = listed && machine === undefined && lookedUp;
  const present = !revoked && !unknown;
  const latest = session.latest_engine_version;
  const update =
    present &&
    machine !== undefined &&
    latest !== undefined &&
    engineStanding(machine.engine_version, latest) === 'behind'
      ? {
          from: engineVersionText(machine.engine_version) ?? '',
          to: latest,
          way: engineUpdateWay(machine.engine_version, cfg.installCommand),
        }
      : null;

  const resources = res?.state === 'ok' ? res.value.resources : [];
  const entries = <T extends InventoryItem>(items: T[]) =>
    machine === undefined ? [] : items.map((item) => ({ machine, item }));
  const apps = entries(resources.filter(isApp));
  const terminals = entries(resources.filter(isTerminal));
  const loading = present && (machine === undefined || res === undefined || res.state === 'loading');
  // A section's count is its main list's: the Stopped fold counts its own.
  const live = (es: readonly { item: InventoryItem }[]) => es.filter((e) => !stopped(e.item)).length;

  return (
    <div className="flex flex-col gap-6">
      {waiting > 0 && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
          Waiting for sign-out clean-up in this browser to finish before opening…
        </p>
      )}
      <div className="flex flex-col gap-3">
        <a
          href="/machines"
          className="inline-flex items-center gap-1.5 self-start rounded-md text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(e) => {
            e.preventDefault();
            navigate('/machines');
          }}
        >
          <ArrowLeftIcon className="size-4" aria-hidden="true" />
          Machines
        </a>
        <PageHeader
          title={alias}
          description={
            machine !== undefined ? (
              <div className="flex flex-col gap-1">
                <MachineStatus m={machine} className="text-sm" />
                <EngineVersion m={machine} className="text-sm" />
              </div>
            ) : undefined
          }
          actions={
            <>
              {present && machine !== undefined && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => dialogs.open({ kind: 'rename-machine', machineId })}
                >
                  <PencilSimpleIcon aria-hidden="true" />
                  Rename
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  clear();
                  void inv.reload();
                }}
              >
                <ArrowsClockwiseIcon aria-hidden="true" />
                Refresh
              </Button>
            </>
          }
        />
      </div>
      {revoked && (
        <Alert icon={ProhibitIcon}>
          This machine was removed. Its engine stopped, and it can only come back by enrolling again.
        </Alert>
      )}
      {unknown && <Alert variant="destructive">There is no such machine in your account.</Alert>}
      {update !== null && <EngineUpdate alias={alias} from={update.from} to={update.to} way={update.way} />}
      {notice === 'refreshing' && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
          Refreshing the list…
        </p>
      )}
      {notice === 'stale' && (
        <Alert role="status">
          The machine has not reported this change yet, so the lists below may be out of date. Refresh to
          check again.
        </Alert>
      )}
      {res?.state === 'error' && (
        <Alert variant="destructive">
          <p>{res.message}</p>
          <Button
            size="xs"
            variant="destructive-outline"
            className="mt-2"
            onClick={() => void inv.reloadMachine(machineId)}
          >
            Try again
          </Button>
        </Alert>
      )}
      {present && res?.state !== 'error' && (
        <>
          <Section
            title="Apps"
            count={live(apps)}
            action={
              <Button size="sm" variant="outline" onClick={() => dialogs.open({ kind: 'app', machineId })}>
                <PlusIcon aria-hidden="true" />
                Connect app
              </Button>
            }
          >
            {loading ? (
              <CardsLoading label="apps" count={2} />
            ) : (
              <ResourceList label="Apps" entries={apps} loading={false} empty="No apps connected yet." />
            )}
          </Section>
          <Section
            title="Terminals"
            count={live(terminals)}
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={() => dialogs.open({ kind: 'terminal', machineId })}
              >
                <PlusIcon aria-hidden="true" />
                New terminal
              </Button>
            }
          >
            {loading ? (
              <CardsLoading label="terminals" count={2} />
            ) : (
              <ResourceList label="Terminals" entries={terminals} loading={false} empty="No terminals yet." />
            )}
          </Section>
          {res?.state === 'ok' && res.value.unknown.length > 0 && (
            <Alert>
              {res.value.unknown.length === 1
                ? '1 terminal or app has'
                : `${res.value.unknown.length} terminals or apps have`}{' '}
              not been seen since the machine&apos;s state was reset.
            </Alert>
          )}
        </>
      )}
      {present && machine !== undefined && (
        <>
          <Separator className="mt-2" />
          <ProgramCopySetting machineId={machineId} />
          <Separator />
          <section
            aria-label="Remove machine"
            className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex flex-col gap-0.5">
              <h2 className="text-sm font-semibold">Remove this machine</h2>
              <p className="text-sm text-muted-foreground">
                Its engine stops and it leaves your account. It can only come back by enrolling again.
              </p>
            </div>
            <Button
              variant="destructive-outline"
              className="self-start sm:self-auto"
              onClick={() => setRemoving(true)}
            >
              <TrashIcon aria-hidden="true" />
              Remove machine
            </Button>
          </section>
          {removing && (
            <RemoveMachineDialog machineId={machineId} alias={alias} onClose={() => setRemoving(false)} />
          )}
        </>
      )}
    </div>
  );
}
// scratch: an ordinary dashboard change (gate timing)
