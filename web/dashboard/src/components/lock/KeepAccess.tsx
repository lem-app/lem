// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a new Lock, or a Change that ended everything, took from the owner's own machines: the network they were
// in, and their access to each other. One press gives back all that is ticked, and takes away what the person
// unticked. What the page cannot give back it leaves as it is: ended.

import { CircleNotchIcon, FingerprintIcon } from '@phosphor-icons/react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Button } from '@lem/design-system/react/button';
import { useLem, useLock } from '@/app-context';
import { heldKey, usePairs } from '@/components/services/use-access';
import { Text } from '@/components/sharing/bits';
import { isGone } from '@/lib/access';
import { givesShell, localAddress, reachAddress, SHELL_TEXT } from '@/lib/access-view';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { dropAccess, endedIn, keepAccess, type EndedAccess } from '@/lib/keep-access';
import { removedHere } from '@/lib/removed';
import { isSilent } from '@/lock/shares';
import { STANDING_TEXT } from '@/lock/keeper';
import { isPlaceholder } from '@/machine/open-names';
import { notListed } from './LockNetwork';
import { useListed, useLockRows } from './MachineNames';
import { useBefore, useNetwork, useSigning } from './use-network';

const keyOf = (e: EndedAccess): string => `${e.at} ${e.id}`;

// isNew: Lock was turned on just now, so its network has had no list yet.
export function KeepAccess({ isNew = false }: { isNew?: boolean }) {
  const lem = useLem();
  const { reloadMachine, resources, machines: list } = useInventory();
  const view = useLock();
  const network = useNetwork();
  const machines = useListed();
  const all = useLockRows();
  const { busy: isSigning, failed, sign } = useSigning();
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [isRunning, setRunning] = useState(false);
  const [why, setWhy] = useState<ReadonlyMap<string, string>>(new Map());
  const [isDone, setDone] = useState(false);

  const before = useBefore(isNew);
  const ended = useMemo(() => (network === null ? [] : endedIn(view)), [network, view]);
  const pairs = usePairs(useMemo(() => ended.flatMap((e) => e.halves), [ended]));
  const known = useMemo(
    () => ({ lock: view, machines, removed: removedHere(lem.session.user.id) }),
    [view, machines, lem.session.user.id],
  );
  const isLost = ({ at, grant, halves }: EndedAccess) =>
    (grant?.grantee.kind === 'machine' && isGone(known, at, grant.grantee)) ||
    halves.some((h) => isGone(known, h.at, h.link.host));

  const name = (id: string) => all.find((r) => r.id === id)?.name ?? notListed(id);
  const who = ({ grant, halves }: EndedAccess) => {
    if (grant?.grantee.kind === 'network') return 'All machines';
    return grant === null ? halves.map((h) => name(h.at)).join(', ') : name(grant.grantee.machine);
  };
  const listed = ({ at, resource }: EndedAccess) => {
    const it = resources[at];
    return it?.state === 'ok' ? it.value.services?.find((x) => x.ref.id === resource) : undefined;
  };
  const service = (e: EndedAccess) => {
    const { resource } = e;
    const s = listed(e);
    return s === undefined || isPlaceholder(s) ? `Service (${resource.slice(-6)})` : s.label;
  };
  const ports = ({ halves }: EndedAccess) =>
    halves.flatMap((h) => {
      const { listen } = h.link;
      if (listen === undefined) return [];
      const pair = pairs.get(heldKey(h));
      return [pair === undefined ? localAddress(listen.port) : reachAddress(listen, pair)];
    });
  const isShell = (e: EndedAccess) => {
    const s = listed(e);
    return s !== undefined && !off.has(keyOf(e)) && !isLost(e) && givesShell(known, e.at, s);
  };
  const isEmpty = before.length === 0 && ended.every((e) => isLost(e) && !off.has(keyOf(e)));
  const isBusy = isSigning || isRunning;
  const row = (e: EndedAccess) => [keyOf(e), who(e), service(e), ...ports(e), isLost(e)].join(' ');
  const shown = [...before, ...ended.map(row), ...off].join('\n');
  const isRead = list.state === 'ok';
  const { armed, guard, say } = useArming(shown, isEmpty || isBusy || !isRead);
  useEffect(() => {
    if (!isEmpty) setDone(false);
  }, [isEmpty]);

  if (network === null || (isEmpty && !isDone)) return null;
  if (isEmpty)
    return (
      <p role="status" className="text-sm">
        Access kept
      </p>
    );

  const go = async () => {
    const ids = before.filter((id) => !off.has(id));
    const rows = ended.filter((e) => off.has(keyOf(e)) || !isLost(e));
    let isKept = ids.length > 0;
    if (isKept && !(await sign(ids, network))) return;
    setRunning(true);
    setWhy(new Map());
    const deps = { lem, reloadMachine, known: () => ({ ...known, lock: lem.lock.view }) };
    const one = async (e: EndedAccess) => {
      const isOff = off.has(keyOf(e));
      try {
        await (isOff ? dropAccess(deps, e) : keepAccess(deps, e));
        isKept ||= !isOff;
      } catch (x) {
        const no = isOff ? 'Not removed. Try again.' : 'Not kept. Try again.';
        setWhy((w) => new Map(w).set(keyOf(e), isSilent(x) ? STANDING_TEXT.offline : no));
      }
    };
    const at = [...new Set(rows.map((e) => e.at))];
    await Promise.all(
      at.map(async (id) => {
        for (const e of rows) if (e.at === id) await one(e);
      }),
    );
    setRunning(false);
    setDone(isKept);
  };
  const tick = (key: string, on: boolean) => {
    const next = new Set(off);
    if (on) next.delete(key);
    else next.add(key);
    setOff(next);
  };
  return (
    <div className="flex min-w-0 flex-col gap-3 text-left" data-testid="keep-access">
      {before.length > 0 && (
        <Ticks legend="In your network">
          {before.map((id) => (
            <Tick key={id} ticked={!off.has(id)} disabled={isBusy} onTick={(on) => tick(id, on)}>
              <Text value={name(id)} className="font-medium" />
            </Tick>
          ))}
        </Ticks>
      )}
      {ended.length > 0 && (
        <Ticks legend="Access">
          {ended.map((e) => (
            <Tick
              key={keyOf(e)}
              ticked={!off.has(keyOf(e)) && !isLost(e)}
              disabled={isBusy || isLost(e)}
              onTick={(on) => tick(keyOf(e), on)}
            >
              <Text value={who(e)} className="font-medium" />
              <span className="min-w-0 text-xs text-muted-foreground">
                <Text value={service(e)} /> <span aria-hidden="true">·</span> <Text value={name(e.at)} />
                {ports(e).map((p) => (
                  <code key={p} className="block font-mono">
                    {p}
                  </code>
                ))}
              </span>
              {why.has(keyOf(e)) && (
                <span role="alert" className="text-xs text-red-700">
                  {why.get(keyOf(e))}
                </span>
              )}
            </Tick>
          ))}
        </Ticks>
      )}
      {ended.some(isShell) && <p className="text-sm">{SHELL_TEXT}</p>}
      {failed !== null && (
        <p role="alert" className="text-sm text-red-700">
          {failed}
        </p>
      )}
      <Button
        className="self-start"
        data-arm="keep"
        disabled={isBusy || !isRead}
        aria-disabled={!armed}
        onClick={guard('keep', () => void go())}
      >
        {isBusy ? (
          <CircleNotchIcon className="animate-spin" aria-hidden="true" />
        ) : (
          <FingerprintIcon aria-hidden="true" />
        )}
        {say('keep', 'Keep access')}
      </Button>
    </div>
  );
}

function Ticks({ legend, children }: { legend: string; children: ReactNode }) {
  return (
    <fieldset className="min-w-0">
      <legend className="mb-1 text-sm font-semibold">{legend}</legend>
      <div className="flex flex-col divide-y divide-border">{children}</div>
    </fieldset>
  );
}

function Tick({
  ticked,
  disabled,
  onTick,
  children,
}: {
  ticked: boolean;
  disabled: boolean;
  onTick: (on: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label className="flex min-w-0 items-start gap-3 py-2.5 text-sm max-md:min-h-11">
      <input
        type="checkbox"
        className="mt-0.5 size-4 shrink-0 accent-foreground"
        checked={ticked}
        disabled={disabled}
        onChange={(e) => onTick(e.target.checked)}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-1">{children}</span>
    </label>
  );
}
