// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which of the owner's machines reach a service: a switch for all of them and one for each, and one press for all
// that was switched.

import { CircleNotchIcon, PencilSimpleIcon, TrashIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { Dot } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import { Alert } from '@lem/design-system/react/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import { Switch } from '@lem/design-system/react/switch';
import { OperationUnsettled, serviceDelete } from '@/api/operations';
import type { MachineSummary, ResourceListResponse, ServiceItem } from '@/api/types';
import { useDialogs, useHoldDialog, type DialogProps } from '@/components/dialogs/controller';
import { useOperate } from '@/components/dialogs/operate';
import { rowName, untold } from '@/components/lock/standing';
import { Text } from '@/components/sharing/bits';
import { hasIt, isMember, isNoneInNetwork, takesAllMachines } from '@/lib/access';
import { giveAccess, takeAccess, type To } from '@/lib/access-ops';
import {
  endsSoon,
  givesShell,
  grantRows,
  isNetwork,
  isUntold,
  REACHES_NONE,
  SHELL_TEXT,
  type GrantRow,
} from '@/lib/access-view';
import { useArming } from '@/lib/arming';
import { newerEngineNeeded } from '@/lib/engine-features';
import { useInventory } from '@/lib/inventory';
import { machineUp } from '@/lib/resource-status';
import { navigate } from '@/lib/router';
import { settingsPath } from '@/lib/settings-pages';
import { tabStorage } from '@/lib/sharing';
import type { LockView } from '@/lock/keeper';
import { stepUp } from '@/session/step-up';
import { accessPath, accessTrouble, operateTrouble, useAccessOps, useKnown, useLists } from './use-access';

const ALL = 'all';

const OUTSIDE_TEXT: Record<LockView['state'], string> = {
  open: 'Only machines in your network can be given access. Choose them in Settings, under Lock.',
  locked:
    'Only machines in your network can be given access. To choose them, use your passkey in Settings, under Lock.',
  off: 'Lock is off, but this machine is still locked. Check it in Settings, under Lock.',
};

export function ServiceDialog({ request, close }: DialogProps<'service'>) {
  const inv = useInventory();
  const machine = inv.machine(request.machineId);
  const list = inv.resources[request.machineId];
  const service =
    list?.state === 'ok' ? list.value.services?.find((s) => s.ref.id === request.id) : undefined;
  if (machine === undefined || list?.state !== 'ok' || service === undefined) return null;
  return <Access machine={machine} list={list.value} service={service} to={request.to ?? []} close={close} />;
}

const whoOf = ({ grant: { grantee } }: GrantRow): string =>
  grantee.kind === 'machine' ? grantee.machine : ALL;

function Access({
  machine,
  list,
  service,
  to,
  close,
}: {
  machine: MachineSummary;
  list: ResourceListResponse;
  service: ServiceItem;
  to: readonly string[];
  close: () => void;
}) {
  const ops = useAccessOps();
  const known = useKnown();
  const lists = useLists();
  const dialogs = useDialogs();
  const operate = useOperate();
  const { active, reloadMachine } = useInventory();
  const at = machine.machine_id;
  const id = service.ref.id;
  const rows = grantRows(known, at, list, id, Date.now());
  const given = new Set(rows.filter((r) => r.state === 'given').map(whoOf));
  const [draft, setDraft] = useState<ReadonlyMap<string, boolean>>(() => new Map(to.map((x) => [x, true])));
  const [busy, setBusy] = useState<'access' | 'delete' | null>(null);
  const [isAsked, setAsked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useHoldDialog(busy !== null);

  const others = active.filter((m) => m.machine_id !== at && !known.removed.has(m.machine_id));
  const canGive = (who: string): boolean =>
    who === ALL ? takesAllMachines(known, at) : isMember(known, who, at);
  const isOn = (who: string) => draft.get(who) ?? given.has(who);
  const isAll = isOn(ALL);
  const isOut = (who: string) => !isOn(who) && !canGive(who);
  const isTooOld = (m: MachineSummary) => newerEngineNeeded('network', m.engine_version) !== null;
  const isHelped = !untold(known.lock) && others.some((m) => isOut(m.machine_id) && !isTooOld(m));
  const choices = [ALL, ...others.map((m) => m.machine_id)];
  const gives = choices.filter((w) => isOn(w) && !given.has(w) && canGive(w));
  const offs = rows.filter((r) => r.state === 'given' && !isOn(whoOf(r)));
  const takes = [...offs, ...rows.filter((r) => r.state === 'changed' && gives.includes(whoOf(r)))];
  const canChange = machineUp(machine) && list.access_rev !== undefined && !isUntold(known, at, 'grants');
  const isChanged = gives.length + takes.length > 0;
  const shown = [...gives, '-', ...takes.map((r) => r.grant.id)].join(' ');
  const { armed, guard, say } = useArming(shown, !isChanged || busy !== null);

  const save = async () => {
    setBusy('access');
    setError(null);
    try {
      // First, as it asks for no new sign-in.
      if (takes.length > 0)
        await takeAccess(
          ops,
          at,
          takes.map((r) => r.grant),
        );
      if (gives.length > 0) {
        const all = gives.map((w): To => {
          if (w === ALL) return { kind: 'network' };
          const m = others.find((x) => x.machine_id === w);
          return { kind: 'machine', id: w, name: m === undefined ? 'Machine' : rowName(m) };
        });
        await giveAccess(ops, at, id, all);
      }
      setDraft(new Map());
    } catch (e) {
      if (e instanceof OperationUnsettled && e.code === 'reauth_required') {
        stepUp(tabStorage(), accessPath(at, id, gives));
        return;
      }
      setError(accessTrouble(e));
      void reloadMachine(at);
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    setBusy('delete');
    setError(null);
    const out = await operate(at, serviceDelete(id));
    setBusy(null);
    if (!out.ok) {
      setError(operateTrouble(out));
      return;
    }
    ops.inventory.accessMoved();
    close();
  };
  const set = (who: string, on: boolean) => {
    const next = new Map(draft);
    if (on === given.has(who)) next.delete(who);
    else next.set(who, on);
    setDraft(next);
  };

  const connected = new Set(
    machineUp(machine) ? list.attached?.filter((x) => x.resource === id).map((x) => x.machine) : [],
  );
  const noteOf = (who: string): string | null => {
    const mine = rows.filter((r) => whoOf(r) === who);
    const on = mine.find((r) => r.state === 'given');
    const none = who === ALL && isAll && isNoneInNetwork(known, at) ? REACHES_NONE : null;
    if (on !== undefined) return endsSoon(on.grant.not_after, Date.now()) ?? none;
    if (none !== null) return none;
    if (mine.some((r) => r.state === 'ending')) return 'Ending';
    if (mine.some((r) => r.state === 'changed')) return 'Machine changed';
    if (mine.some((r) => r.state === 'ended')) return 'Ended';
    const all = rows.find((r) => r.state === 'given' && isNetwork(r.grant.grantee))?.grant;
    if (who === ALL || all === undefined || !isAll || !canGive(who)) return null;
    return hasIt(known, lists, at, all, who, Date.now()) ? null : 'Waiting for a change';
  };
  const gone = rows.filter(
    (r) => !isNetwork(r.grant.grantee) && !others.some((m) => m.machine_id === whoOf(r)),
  );
  const asks = isChanged || draft.size > 0;
  return (
    <Dialog open onOpenChange={(o) => !o && busy === null && close()}>
      <DialogHeader>
        <DialogTitle className="truncate">{service.label}</DialogTitle>
        <DialogDescription>
          On <Text value={rowName(machine)} />
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <section aria-label="Access" className="flex flex-col gap-1.5">
          <h3 className="text-sm font-semibold">Access</h3>
          {isUntold(known, at, 'grants') && (
            <p className="text-sm text-muted-foreground">Could not be checked</p>
          )}
          <ul className="divide-y divide-border rounded-lg border border-border">
            <Choice
              name="All machines"
              note={noteOf(ALL)}
              isOn={isAll}
              isOff={!canChange || busy !== null || !(canGive(ALL) || isAll)}
              onSet={(on) => set(ALL, on)}
            />
            {others.map((m) => {
              const who = m.machine_id;
              return (
                <Choice
                  key={who}
                  name={rowName(m)}
                  note={noteOf(who)}
                  isConnected={connected.has(who)}
                  out={
                    !isOut(who) ? null : isTooOld(m) ? 'Update its Lem Engine first' : 'Not in your network'
                  }
                  isOn={isOn(who) || (isAll && !isOut(who))}
                  isOff={!canChange || busy !== null || isAll}
                  onSet={(on) => set(who, on)}
                />
              );
            })}
            {gone.map((r) => {
              const who = whoOf(r);
              return (
                <Choice
                  key={r.grant.id}
                  name={`Not in your list (${who.slice(-6)})`}
                  note={noteOf(who)}
                  isOn={isOn(who)}
                  isOff={!canChange || busy !== null}
                  onSet={r.state === 'given' ? (on) => set(who, on) : null}
                />
              );
            })}
          </ul>
          {isHelped && (
            <div className="flex flex-col items-start gap-2 text-sm text-muted-foreground">
              <p>{OUTSIDE_TEXT[known.lock.state]}</p>
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={() => {
                  close();
                  navigate(settingsPath('lock'));
                }}
              >
                Lock settings
              </Button>
            </div>
          )}
          {gives.length > 0 && givesShell(known, at, service) && <p className="text-sm">{SHELL_TEXT}</p>}
        </section>
        {error !== null && <Alert variant="destructive">{error}</Alert>}
        {isAsked && (
          <Alert
            variant="destructive"
            icon={TrashIcon}
            role="alertdialog"
            aria-label={`Delete ${service.label}`}
          >
            <p className="font-medium">
              Delete the service <strong>{service.label}</strong>?
            </p>
            <p className="mt-1">Every machine loses its access. The program behind it keeps running.</p>
          </Alert>
        )}
      </DialogBody>
      <DialogFooter>
        {isAsked ? (
          <>
            <Button variant="outline" disabled={busy !== null} onClick={() => setAsked(false)}>
              Cancel
            </Button>
            <Button variant="destructive" disabled={busy !== null} onClick={() => void remove()}>
              {busy === 'delete' ? (
                <CircleNotchIcon className="animate-spin" aria-hidden="true" />
              ) : (
                <TrashIcon aria-hidden="true" />
              )}
              Delete
            </Button>
          </>
        ) : asks ? (
          <>
            <Button variant="outline" disabled={busy !== null} onClick={() => setDraft(new Map())}>
              Cancel
            </Button>
            <Button
              data-arm="access"
              disabled={busy !== null || !isChanged}
              aria-disabled={!armed}
              onClick={guard('access', () => void save())}
            >
              {busy === 'access' && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
              {say('access', offs.length > 0 ? 'Save' : 'Give access')}
            </Button>
          </>
        ) : (
          <>
            <Button variant="destructive-outline" disabled={!canChange} onClick={() => setAsked(true)}>
              <TrashIcon aria-hidden="true" />
              Delete
            </Button>
            <Button
              variant="outline"
              disabled={!canChange}
              onClick={() => dialogs.open({ kind: 'rename-service', machineId: at, id })}
            >
              <PencilSimpleIcon aria-hidden="true" />
              Rename
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}

function Choice({
  name,
  note,
  isOn,
  isOff,
  out = null,
  isConnected = false,
  onSet,
}: {
  name: string;
  note: string | null;
  isOn: boolean;
  isOff: boolean;
  // Why it can be given nothing.
  out?: string | null;
  isConnected?: boolean;
  // Null where there is nothing to switch.
  onSet: ((on: boolean) => void) | null;
}) {
  return (
    <li className="flex min-h-11 items-center gap-3 px-3.5 py-2 text-sm">
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {isConnected && (
          <>
            <Dot tone="green" />
            <span className="sr-only">Connected</span>
          </>
        )}
        <Text value={name} className="font-medium" />
        {note !== null && <span className="shrink-0 text-xs text-muted-foreground">{note}</span>}
      </span>
      {out !== null ? (
        <span className="shrink-0 text-xs text-muted-foreground">{out}</span>
      ) : onSet === null ? null : (
        <Switch aria-label={name} checked={isOn} disabled={isOff} onCheckedChange={onSet} />
      )}
    </li>
  );
}
