// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The shares that end when Lock is turned on or a passkey goes, and which of them to give again. The
// names are the control plane's word, so nothing is chosen beforehand and there is no way to choose all.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from '@lem/design-system/react/card';
import type { ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { useOwnedSeen, useReports } from '@/components/sharing/actions';
import { RoleBadge, Text } from '@/components/sharing/bits';
import { useInventory } from '@/lib/inventory';
import { usePoll, useSharing } from '@/lib/share-store';
import { dateText, granteeName, isAppShare, machineName, resourceName } from '@/lib/sharing';
import {
  GUEST_LINE,
  isSilent,
  keepable,
  keepShares,
  OFFLINE,
  report,
  shareTrouble,
  TAKEN_MS,
  underLock,
  type KeptShare,
} from '@/lock/shares';

export interface KeepState {
  // By share ID, each as it was shown when it was ticked.
  chosen: ReadonlyMap<string, KeptShare>;
  onChosen: (next: ReadonlyMap<string, KeptShare>) => void;
  // How each went, once run() was called: null for kept.
  results: ReadonlyMap<string, unknown> | null;
  // Resolves once this machine signed that it took the Change. One question a machine, whoever asks.
  took: (machineId: string) => Promise<void>;
}

export interface Keeping {
  props: KeepState;
  running: boolean;
  // After the Change was signed. Needs no touch, and never rejects. locked: machines that have signed
  // since that they took it, which are not asked again.
  run: (locked?: readonly string[]) => Promise<void>;
}

export function useKeepShares(): Keeping {
  const lem = useLem();
  const [chosen, onChosen] = useState<ReadonlyMap<string, KeptShare>>(new Map());
  const [results, setResults] = useState<ReadonlyMap<string, unknown> | null>(null);
  const [running, setRunning] = useState(false);
  const started = useRef(false);
  const asks = useRef(new Map<string, Promise<void>>());
  const { lock } = lem;
  const took = useCallback(
    (id: string): Promise<void> => {
      const p = asks.current.get(id) ?? report(lock, id, TAKEN_MS);
      asks.current.set(id, p);
      return p;
    },
    [lock],
  );
  const run = useCallback(
    async (locked: readonly string[] = []) => {
      if (started.current) return;
      started.current = true;
      setRunning(true);
      for (const id of locked)
        // Only where what it told of its shares is from after the Change, which ended each of them.
        if (lem.lock.view.machines.get(id)?.shares?.every((s) => s.ended) === true)
          asks.current.set(id, Promise.resolve());
      // As it was ticked when the caller's button was pressed: the list has moved on with the Change.
      onChosen(chosen);
      setResults(new Map());
      await keepShares(
        lem,
        [...chosen.values()],
        (id, why) => setResults((r) => new Map(r ?? []).set(id, why)),
        took,
      );
      setRunning(false);
    },
    [lem, chosen, took],
  );
  return useMemo(
    () => ({ props: { chosen, onChosen, results, took }, running, run }),
    [chosen, results, took, running, run],
  );
}

// All that a row says of a share.
const shownOf = (k: KeptShare): string =>
  JSON.stringify([k.machineId, k.resource, k.grantee, k.role, k.was, k.end, k.name, k.item.grantee_email]);

type Ended = 'asking' | 'yes' | 'offline' | 'no';
const ENDED_TEXT: Record<Ended, string> = {
  asking: 'Asking the machine…',
  yes: 'Ended',
  offline: OFFLINE,
  no: 'Not confirmed',
};

interface Row {
  share: ShareItem;
  kept: KeptShare | 'late';
}

export function KeepShares({
  machineIds,
  chosen,
  onChosen,
  results,
  took,
}: KeepState & { machineIds: readonly string[] }) {
  const { state } = useSharing();
  const owned = useOwnedSeen();
  const inv = useInventory();
  const { lock } = useLem();
  usePoll('owned');
  const [now] = useState(() => Date.now());
  const rows = useMemo<Row[]>(() => {
    if (owned.state !== 'ok') return [];
    return owned.value.flatMap(({ share, on }) => {
      // One the owner stopped is not offered again, though the machine has yet to end it.
      if (on === 'lingers' || share.state !== 'active' || !machineIds.includes(share.machine_id)) return [];
      const kept = keepable(share, now);
      return kept === 'over' ? [] : [{ share, kept }];
    });
  }, [owned, machineIds, now]);
  // The list as it stood when the Change was signed: every share on it has ended since.
  const [frozen, setFrozen] = useState<Row[] | null>(null);
  useEffect(() => {
    if (results !== null) setFrozen((f) => f ?? rows);
  }, [results, rows]);
  const shown = frozen ?? rows;
  const withRows = [...new Set(shown.map((r) => r.share.machine_id))].sort().join(' ');
  // What a machine under Lock holds is asked before the Change. One that the Change itself locks has
  // nothing to add then.
  const [before] = useState(() => lock.view);
  useReports(withRows.split(' ').filter((id) => id !== '' && underLock(before, id)));
  // Each machine says for itself that the shares on it ended, by signing that it took the Change.
  const running = results !== null;
  const [ended, setEnded] = useState<ReadonlyMap<string, Ended>>(new Map());
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (!running) return;
    for (const id of withRows.split(' ')) {
      if (id === '' || asked.current.has(id)) continue;
      asked.current.add(id);
      const say = (e: Ended) => setEnded((m) => new Map(m).set(id, e));
      took(id).then(
        () => say('yes'),
        (e: unknown) => say(isSilent(e) ? 'offline' : 'no'),
      );
    }
  }, [running, withRows, took]);
  const cut = machineIds.some((id) => lock.view.machines.get(id)?.sharesCut === true);

  // A share that no longer is what was ticked is not kept on that tick.
  useEffect(() => {
    if (results !== null || owned.state !== 'ok') return;
    const still = [...chosen].filter(([id, k]) =>
      rows.some((r) => r.share.id === id && r.kept !== 'late' && shownOf(r.kept) === shownOf(k)),
    );
    if (still.length !== chosen.size) onChosen(new Map(still));
  }, [rows, owned.state, chosen, onChosen, results]);

  if (state !== 'on') return null;
  if (owned.state === 'error')
    return <Alert>Your shares could not be read. Every one on these machines ends.</Alert>;
  if (shown.length === 0 && !cut) return null;

  const toggle = (r: Row, on: boolean) => {
    const next = new Map(chosen);
    if (on && r.kept !== 'late') next.set(r.share.id, r.kept);
    else next.delete(r.share.id);
    onChosen(next);
  };
  return (
    <fieldset className="flex min-w-0 flex-col gap-1 text-left" data-testid="keep-shares">
      <legend className="mb-1 text-sm font-semibold">
        {running ? 'Your shares on these machines' : 'These shares end. Tick any to share again.'}
      </legend>
      <ul className="flex flex-col divide-y divide-border">
        {shown.map((r) => (
          <KeepRow
            key={r.share.id}
            // Once under way, the terms that were ticked: the list may say something else by now.
            row={results === null ? r : { ...r, kept: chosen.get(r.share.id) ?? r.kept }}
            ended={running ? (ended.get(r.share.machine_id) ?? 'asking') : null}
            alias={inv.machine(r.share.machine_id)?.alias ?? machineName(r.share)}
            ticked={chosen.has(r.share.id)}
            result={
              results === null || !chosen.has(r.share.id) ? undefined : (results.get(r.share.id) ?? 'wait')
            }
            kept={results?.has(r.share.id) === true && results.get(r.share.id) === null}
            onTick={results === null ? (on) => toggle(r, on) : null}
          />
        ))}
      </ul>
      {cut && <p className="text-xs text-muted-foreground">There are more than are shown here.</p>}
      <p className="text-xs text-muted-foreground">{GUEST_LINE}</p>
    </fieldset>
  );
}

function KeepRow({
  row: { share, kept },
  alias,
  ticked,
  result,
  kept: done,
  ended,
  onTick,
}: {
  row: Row;
  alias: string;
  ticked: boolean;
  // undefined: not chosen, or nothing has run yet. 'wait': no answer yet.
  result: unknown;
  kept: boolean;
  // null: the Change is still to come.
  ended: Ended | null;
  onTick: ((on: boolean) => void) | null;
}) {
  const late = kept === 'late';
  return (
    <li>
      <label className="flex min-w-0 items-start gap-3 py-2.5 text-sm max-md:min-h-11">
        {onTick !== null && (
          <input
            type="checkbox"
            className="mt-0.5 size-4 shrink-0 accent-foreground"
            checked={ticked}
            disabled={late}
            onChange={(e) => onTick(e.target.checked)}
          />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <Text value={granteeName(share)} className="font-medium" />
            {share.grantee_email !== undefined && (
              <Text value={share.grantee_email} className="text-muted-foreground" />
            )}
            <RoleBadge role={late ? share.role : kept.role} />
          </span>
          <span className="min-w-0 text-xs text-muted-foreground">
            <Text value={resourceName(share)} /> <span aria-hidden="true">·</span> <Text value={alias} />
          </span>
          {/* An end is true of what is yet to end, and of what was given again. */}
          {(ended === null || done) && (
            <span className="text-xs text-muted-foreground">
              {late ? 'Its end is too far off to keep' : `Until ${dateText(kept.end)}`}
            </span>
          )}
          {ended !== null && (
            <span role="status" className={done ? 'text-xs text-green-800' : 'text-xs text-amber-900'}>
              {result === undefined
                ? ENDED_TEXT[ended]
                : done
                  ? 'Shared again'
                  : result === 'wait'
                    ? 'Sharing again…'
                    : `${ended === 'yes' ? 'Ended. ' : ''}${shareTrouble(result, isAppShare(share))}`}
            </span>
          )}
        </span>
      </label>
    </li>
  );
}
