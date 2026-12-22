// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The shares that end when Lock is turned on or a passkey goes, and which of them to give again. The
// names are the control plane's word, so nothing is chosen beforehand and there is no way to choose all.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { useOwnedSeen, useReports } from '@/components/sharing/actions';
import { RoleBadge, Text } from '@/components/sharing/bits';
import { Alert } from '@/components/ui/card';
import { useInventory } from '@/lib/inventory';
import { usePoll, useSharing } from '@/lib/share-store';
import { dateText, granteeName, isAppShare, machineName, resourceName } from '@/lib/sharing';
import { GUEST_LINE, keepable, keepShares, shareTrouble, type KeptShare } from '@/lock/shares';

export interface KeepState {
  // By share ID, each as it was shown when it was ticked.
  chosen: ReadonlyMap<string, KeptShare>;
  onChosen: (next: ReadonlyMap<string, KeptShare>) => void;
  // How each went, once run() was called: null for kept.
  results: ReadonlyMap<string, unknown> | null;
}

export interface Keeping {
  props: KeepState;
  running: boolean;
  // After the Change was signed. Needs no touch, and never rejects.
  run: () => Promise<void>;
}

export function useKeepShares(): Keeping {
  const lem = useLem();
  const [chosen, onChosen] = useState<ReadonlyMap<string, KeptShare>>(new Map());
  const [results, setResults] = useState<ReadonlyMap<string, unknown> | null>(null);
  const [running, setRunning] = useState(false);
  const started = useRef(false);
  const run = useCallback(async () => {
    if (started.current) return;
    started.current = true;
    setRunning(true);
    // As it was ticked when the caller's button was pressed: the list has moved on with the Change.
    onChosen(chosen);
    setResults(new Map());
    await keepShares(lem, [...chosen.values()], (id, why) =>
      setResults((r) => new Map(r ?? []).set(id, why)),
    );
    setRunning(false);
  }, [lem, chosen]);
  return useMemo(
    () => ({ props: { chosen, onChosen, results }, running, run }),
    [chosen, results, running, run],
  );
}

interface Row {
  share: ShareItem;
  kept: KeptShare | 'late';
}

export function KeepShares({
  machineIds,
  chosen,
  onChosen,
  results,
}: KeepState & { machineIds: readonly string[] }) {
  const { state } = useSharing();
  const owned = useOwnedSeen();
  const inv = useInventory();
  const { lock } = useLem();
  usePoll('owned');
  useReports(machineIds);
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
  const cut = machineIds.some((id) => lock.view.machines.get(id)?.sharesCut === true);

  // A share that no longer is what was ticked is not kept on that tick.
  useEffect(() => {
    if (results !== null || owned.state !== 'ok') return;
    const still = [...chosen].filter(([id, k]) =>
      rows.some((r) => r.share.id === id && JSON.stringify(r.kept) === JSON.stringify(k)),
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
        {results === null ? 'These shares end. Tick any to give again.' : 'These shares ended'}
      </legend>
      <ul className="flex flex-col divide-y divide-border">
        {shown.map((r) => (
          <KeepRow
            key={r.share.id}
            // Once under way, the terms that were ticked: the list may say something else by now.
            row={results === null ? r : { ...r, kept: chosen.get(r.share.id) ?? r.kept }}
            over={results !== null}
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
      {cut && <p className="text-xs text-muted-foreground">There are more, and they end too.</p>}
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
  over,
  onTick,
}: {
  row: Row;
  alias: string;
  ticked: boolean;
  // undefined: not chosen, or nothing has run yet. 'wait': no answer yet.
  result: unknown;
  kept: boolean;
  // They have ended: an end is true only of what was given again.
  over: boolean;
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
            <Text value={resourceName(share)} /> on <Text value={alias} />
            {late
              ? over
                ? null
                : ', with an end too far off to keep'
              : over && !done
                ? null
                : `, until ${dateText(kept.end)}`}
          </span>
          {result !== undefined && (
            <span role="status" className={done ? 'text-xs text-green-800' : 'text-xs text-amber-900'}>
              {done
                ? 'Shared again'
                : result === 'wait'
                  ? 'Sharing again…'
                  : shareTrouble(result, alias, isAppShare(share))}
            </span>
          )}
        </span>
      </label>
    </li>
  );
}
