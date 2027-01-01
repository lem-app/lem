// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CaretDownIcon, CircleNotchIcon } from '@phosphor-icons/react';
import { useId, useMemo, useState } from 'react';
import { CommandBox, Dot, type Tone } from '@lem/design-system/react/brand';
import { Alert, Card } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import { Switch } from '@lem/design-system/react/switch';
import type { MachineSummary, ResourceListResponse } from '@/api/types';
import { useDialogs } from '@/components/dialogs/controller';
import { rowName } from '@/components/lock/standing';
import { Section } from '@/components/pages/Section';
import { Text } from '@/components/sharing/bits';
import { mayTrust } from '@/lib/access';
import { setPort } from '@/lib/access-ops';
import {
  endsSoon,
  isUntold,
  reachAddress,
  reachRows,
  REACH_TEXT,
  type ReachRow,
  type ReachState,
} from '@/lib/access-view';
import { machineUp } from '@/lib/resource-status';
import { connectCommand, type TypedPair } from '@/lib/typed-names';
import { isPlaceholder } from '@/machine/open-names';
import { accessTrouble, heldKey, useAccessOps, useKnown, useLists, usePairs } from './use-access';

const TONE: Record<ReachState, Tone> = {
  connected: 'green',
  idle: 'grey',
  ending: 'amber',
  ended: 'grey',
  port_in_use: 'amber',
  no_port: 'amber',
  changed: 'red',
};

export function FromOthers({ machine, list }: { machine: MachineSummary; list: ResourceListResponse }) {
  const known = useKnown();
  const lists = useLists();
  const at = machine.machine_id;
  const isUp = machineUp(machine);
  const rows = useMemo(() => reachRows(known, lists, at, isUp, Date.now()), [known, lists, at, isUp]);
  const pairs = usePairs(useMemo(() => rows.map(({ link }) => ({ at, link })), [at, rows]));
  if (rows.length === 0) {
    if (!isUntold(known, at, 'links') || (list.links?.length ?? 0) === 0) return null;
    return (
      <Section title="From other machines">
        <p className="text-sm text-muted-foreground">Could not be checked</p>
      </Section>
    );
  }
  return (
    <Section title="From other machines" count={rows.length}>
      <Card>
        <ul className="divide-y divide-border" aria-label="From other machines">
          {rows.map((r) => (
            <Row
              key={r.link.id}
              row={r}
              pair={pairs.get(heldKey({ at, link: r.link })) ?? null}
              at={at}
              canChange={
                isUp &&
                list.access_rev !== undefined &&
                (r.link.listen !== undefined || mayTrust(known, at, r.link.host))
              }
            />
          ))}
        </ul>
      </Card>
    </Section>
  );
}

// The row has the names as they are now, and the command those that the machine goes by.
export function useReachName(
  link: Pick<ReachRow['link'], 'host' | 'resource'>,
  pair: TypedPair | null,
): string {
  const known = useKnown();
  const lists = useLists();
  const { machine } = link.host;
  const s = lists(machine)?.services?.find((x) => x.ref.id === link.resource);
  const host = known.machines.find((m) => m.machine_id === machine);
  const service =
    s !== undefined && !isPlaceholder(s)
      ? s.label
      : (pair?.service ?? `Service (${link.resource.slice(-6)})`);
  const on =
    host !== undefined ? rowName(host) : (pair?.machine ?? `Not in your list (${machine.slice(-6)})`);
  return `${service} on ${on}`;
}

function Row({
  row: { link, state },
  pair,
  at,
  canChange,
}: {
  row: ReachRow;
  pair: TypedPair | null;
  at: string;
  canChange: boolean;
}) {
  const ops = useAccessOps();
  const dialogs = useDialogs();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [isOpen, setOpen] = useState(false);
  const portId = useId();
  const name = useReachName(link, pair);
  const soon = state === 'ended' || state === 'ending' ? null : endsSoon(link.not_after, Date.now());
  const isOver = state === 'ended' || state === 'ending';
  const has = isOver ? null : pair;

  const turnOff = async () => {
    setBusy(true);
    setFailed(null);
    try {
      await setPort(ops, at, link.id, undefined);
    } catch (e) {
      setFailed(accessTrouble(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="flex flex-col gap-3 px-5 py-3.5 text-sm" aria-label={name}>
      <div className="relative flex min-w-0 items-center justify-between gap-x-3">
        <Text value={name} className="font-medium" />
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          {soon !== null && <span className="text-amber-800">{soon}</span>}
          {state !== null && (
            <>
              <Dot tone={TONE[state]} />
              <span className="first-letter:uppercase">{REACH_TEXT[state]}</span>
            </>
          )}
          {has !== null && (
            <CaretDownIcon className={cn('sm:hidden', isOpen && 'rotate-180')} aria-hidden="true" />
          )}
        </span>
        {has !== null && (
          <button
            type="button"
            className="absolute -inset-x-5 -inset-y-3.5 sm:hidden"
            aria-label={name}
            aria-expanded={isOpen}
            onClick={() => setOpen(!isOpen)}
          />
        )}
      </div>
      {has !== null && (
        <div className={cn('flex flex-col gap-3', !isOpen && 'max-sm:hidden')}>
          <CommandBox command={connectCommand(has)} className="self-start max-sm:w-full" />
          <div className="flex min-h-8 items-center justify-between gap-3">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2">
              <span id={portId}>Local port</span>
              {link.listen !== undefined && (
                <>
                  <code className="font-mono text-[13px]">{reachAddress(link.listen, has)}</code>
                  <span className="text-xs text-muted-foreground">{link.listen.kind.toUpperCase()}</span>
                </>
              )}
            </span>
            <span className="flex items-center gap-2">
              {busy && <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />}
              <Switch
                aria-label={`Local port: ${name}`}
                checked={link.listen !== undefined}
                disabled={!canChange || busy}
                onCheckedChange={(on) =>
                  on ? dialogs.open({ kind: 'local-port', machineId: at, id: link.id }) : void turnOff()
                }
              />
            </span>
          </div>
        </div>
      )}
      {failed !== null && <Alert variant="destructive">{failed}</Alert>}
    </li>
  );
}
