// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a machine reaches once it is in the network, before the touch that puts it there.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { HeldGrant } from '@/api/types';
import { useLem } from '@/app-context';
import { useReachName } from '@/components/services/FromOthers';
import { useKnown } from '@/components/services/use-access';
import { Text } from '@/components/sharing/bits';
import { report, underLock } from '@/lock/shares';
import { useActive, useLockRows } from './MachineNames';

const TITLE = 'Open to all machines';

// ids: the machines of the network, or none while nothing is asked. Each is asked for what it lets all machines
// in to, by its signed word of now. isAsking: not all of them have answered or failed to.
export function useOpenToAll(ids: readonly string[]): { text: ReactNode; shown: string; isAsking: boolean } {
  const { lock } = useLem();
  const known = useKnown();
  const active = useActive();
  const asked = ids
    .filter((id) => active.some((m) => m.machine_id === id) && underLock(known.lock, id))
    .sort()
    .join(' ');
  const [heard, setHeard] = useState<{ asked: string; said: ReadonlyMap<string, boolean> }>({
    asked: '',
    said: new Map(),
  });
  useEffect(() => {
    if (asked === '') return;
    let live = true;
    setHeard({ asked, said: new Map() });
    for (const id of asked.split(' '))
      void report(lock, id)
        .then(
          () => true,
          () => false,
        )
        .then((ok) => {
          if (live) setHeard((h) => ({ asked, said: new Map([...h.said, [id, ok]]) }));
        });
    return () => {
      live = false;
    };
  }, [lock, asked]);

  const said = heard.asked === asked ? heard.said : null;
  const { grants, silent } = useMemo(() => {
    const grants: { at: string; grant: HeldGrant }[] = [];
    const silent: string[] = [];
    for (const at of asked === '' ? [] : asked.split(' ')) {
      const m = known.lock.machines.get(at);
      for (const grant of m?.grants ?? [])
        if (grant.grantee.kind === 'network' && grant.ended !== true && grant.not_after > Date.now())
          grants.push({ at, grant });
      const hasSaid = said?.get(at);
      if (hasSaid === false || (hasSaid === true && (m?.grants == null || m.accessCut))) silent.push(at);
    }
    return { grants, silent };
  }, [asked, said, known]);
  const isAsking = asked !== '' && asked.split(' ').some((id) => said?.has(id) !== true);
  const text =
    grants.length + silent.length === 0 ? null : (
      <div className="flex flex-col gap-0.5">
        <p className="text-muted-foreground">{TITLE}</p>
        <ul aria-label={TITLE}>
          {grants.map(({ at, grant }) => (
            <Service key={`${at} ${grant.id}`} at={at} resource={grant.resource} />
          ))}
          {silent.map((id) => (
            <Silent key={id} id={id} />
          ))}
        </ul>
      </div>
    );
  const shown = [...grants.map((g) => `${g.at}/${g.grant.id}`), ...silent].join(' ');
  return { text, shown, isAsking };
}

function Service({ at, resource }: { at: string; resource: string }) {
  const name = useReachName({ host: { machine: at }, resource }, null);
  return (
    <li className="min-w-0">
      <Text wrap value={name} className="font-medium" />
    </li>
  );
}

function Silent({ id }: { id: string }) {
  const name = useLockRows().find((r) => r.id === id)?.name ?? `Not in your list (${id.slice(-6)})`;
  return (
    <li className="min-w-0">
      <Text wrap value={name} className="font-medium" />
      <span className="block text-muted-foreground">Could not be checked</span>
    </li>
  );
}
