// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
import { CommandBox, PageHeader } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import { Alert } from '@lem/design-system/react/card';
import { Separator } from '@lem/design-system/react/separator';
import type { AppItem, InventoryItem, MachineSummary, TerminalItem } from '@/api/types';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { useListNotice } from '@/components/dialogs/operate';
import { REMOVE_MACHINE_RESUME } from '@/components/dialogs/RemoveMachineDialog';
import { EngineVersion, MachineStatus } from '@/components/MachineRows';
import { RESTART_TERMINALS_RESUME, RestartTerminals } from '@/components/RestartTerminals';
import { UpdateButton, UpdateStatus } from '@/components/UpdateMachine';
import { CardsLoading, ResourceList } from '@/components/pages/ResourceList';
import { Section } from '@/components/pages/Section';
import { engineUpdateWay, type EngineUpdateWay } from '@/lib/engine-features';
import { engineStanding, engineVersionText } from '@/lib/engine-version';
import { useInventory } from '@/lib/inventory';
import { canUpdate, useMachineUpdate } from '@/lib/machine-update';
import { stopped } from '@/lib/resource-status';
import { navigate } from '@/lib/router';
import { FromOthers } from './services/FromOthers';
import { Services } from './services/Services';
import { accessTrip } from './services/use-access';
import { ProgramCopySetting } from './ProgramCopySetting';

const isTerminal = (r: InventoryItem): r is TerminalItem => r.ref.kind === 'terminal';
const isApp = (r: InventoryItem): r is AppItem => r.ref.kind === 'app';

// An engine that takes machine.update gets the button while online; any other, the command to
// run on the machine.
function EngineUpdate({
  machine,
  alias,
  from,
  to,
  way,
}: {
  machine: MachineSummary;
  alias: string;
  from: string;
  to: string;
  way: EngineUpdateWay;
}) {
  const asked = useMachineUpdate(machine.machine_id) !== undefined;
  const button = canUpdate(machine, to) && (machine.online || asked);
  return (
    <Alert icon={ArrowCircleUpIcon} role="region" aria-label="Engine update">
      <p className="font-medium">Update available: Lem Engine {to}</p>
      {button ? (
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <p className="text-secondary-foreground">
            {alias} runs Lem Engine {from}.
          </p>
          <UpdateButton m={machine} />
          <UpdateStatus m={machine} />
        </div>
      ) : way.by === 'lem-update' ? (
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
  const [restarting] = useState(() => location.search === `?${RESTART_TERMINALS_RESUME}`);
  const { open } = dialogs;
  useEffect(() => {
    const back = location.search;
    const trip = accessTrip(back);
    if (trip !== null) {
      history.replaceState(history.state, '', location.pathname);
      open({ kind: 'service', machineId, ...trip });
      return;
    }
    if (![`?${REMOVE_MACHINE_RESUME}`, `?${RESTART_TERMINALS_RESUME}`].includes(back)) return;
    history.replaceState(history.state, '', location.pathname);
    if (back === `?${REMOVE_MACHINE_RESUME}`) open({ kind: 'remove-machine', machineId });
  }, [open, machineId]);
  const { notice, clear } = useListNotice(machineId);
  const waiting = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.waiting);

  const machine = inv.machine(machineId);
  const alias = machine?.alias ?? machineId;
  const revoked = machine?.status === 'revoked';
  // Perhaps enrolled since the list was read: read once more before saying there is no such
  // machine.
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
  const lack = present && res?.state === 'ok' ? res.value.terminals_lack : undefined;
  const entries = <T extends InventoryItem>(items: T[]) =>
    machine === undefined ? [] : items.map((item) => ({ machine, item }));
  const apps = entries(resources.filter(isApp));
  const terminals = entries(resources.filter(isTerminal));
  const loading = present && (machine === undefined || res === undefined || res.state === 'loading');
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
          This machine was removed. It can only come back by being added again.
        </Alert>
      )}
      {unknown && <Alert variant="destructive">There is no such machine in your account.</Alert>}
      {update !== null && machine !== undefined && (
        <EngineUpdate machine={machine} alias={alias} from={update.from} to={update.to} way={update.way} />
      )}
      {lack !== undefined && (
        <RestartTerminals machineId={machineId} alias={alias} lack={lack} asking={restarting} />
      )}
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
          {machine !== undefined && res?.state === 'ok' && (
            <>
              <Services machine={machine} list={res.value} />
              <FromOthers machine={machine} list={res.value} />
            </>
          )}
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
            <h2 className="text-sm font-semibold">Remove this machine</h2>
            <Button
              variant="destructive-outline"
              className="self-start sm:self-auto"
              onClick={() => dialogs.open({ kind: 'remove-machine', machineId })}
            >
              <TrashIcon aria-hidden="true" />
              Remove machine
            </Button>
          </section>
        </>
      )}
    </div>
  );
}
