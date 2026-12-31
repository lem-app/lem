// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Before a machine is added: what the account's machines left open about Lock, by name, and what to do.

import { CircleNotchIcon } from '@phosphor-icons/react';
import { Button } from '@lem/design-system/react/button';
import { RemoveMachineDialog } from '@/components/dialogs/RemoveMachineDialog';
import { rowName } from '@/components/lock/standing';
import { useArming } from '@/lib/arming';
import { since } from '@/lib/utils';
import type { EnrolFlow, Unheard, Unsure } from '@/machine/link';

export const UNSURE_TITLE = 'Is Lock on?';

const ONLINE: Record<Exclude<Unheard['why'], 'offline'>, string> = {
  silent: 'did not answer.',
  old: 'needs an update to say.',
  changed: 'answered with a different key.',
};

// removing: the machine whose removal is asked for. signIn: leaves for a sign-in that brings that back.
export function UnsureText({
  state,
  flow,
  removing,
  setRemoving,
  signIn,
}: {
  state: Unsure;
  flow: EnrolFlow | null;
  removing: string | null;
  setRemoving: (machineId: string | null) => void;
  signIn: (machineId: string) => void;
}) {
  const offline = state.unheard.filter((u) => u.why === 'offline');
  const online = state.unheard.flatMap(({ machine, why }) => (why === 'offline' ? [] : [{ machine, why }]));
  return (
    <div className="flex flex-col gap-4 text-sm">
      {online.length === 0 ? (
        <p>
          {state.noneOnline
            ? 'None of your machines is online to say.'
            : 'Not all of your machines could say.'}
        </p>
      ) : (
        <ul className="flex flex-col gap-1" aria-label="Machines">
          {online.map(({ machine, why }) => (
            <li key={machine.machine_id} className="break-words">
              <bdi className="font-medium">{rowName(machine)}</bdi> {ONLINE[why]}
            </li>
          ))}
        </ul>
      )}
      {offline.length > 0 && (
        <ul className="divide-y divide-border rounded-lg border border-border" aria-label="Machines">
          {offline.map(({ machine: m }) => (
            <li key={m.machine_id} className="flex items-center gap-3 px-3 py-2">
              <span className="min-w-0 flex-1">
                <bdi className="block truncate font-medium">{rowName(m)}</bdi>
                <span className="block text-xs text-muted-foreground">
                  {m.last_seen !== undefined ? `last seen ${since(m.last_seen)}` : 'never seen'}
                </span>
              </span>
              <Button
                variant="outline"
                size="sm"
                aria-label={`Remove ${rowName(m)}`}
                disabled={state.asked === 'checking'}
                onClick={() => setRemoving(m.machine_id)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-muted-foreground">
        {offline.length > 0 && 'If it is on, turn one of them on first. '}
        Added without Lock, this machine opens in any browser signed in to your account.
      </p>
      {state.asked === 'again' && <p role="status">Still no answer.</p>}
      {removing !== null && (
        <RemoveMachineDialog
          request={{ kind: 'remove-machine', machineId: removing }}
          close={() => setRemoving(null)}
          onRemoved={() => void flow?.removed(removing)}
          signIn={() => signIn(removing)}
        />
      )}
    </div>
  );
}

export function UnsureButtons({ state, flow }: { state: Unsure; flow: EnrolFlow | null }) {
  const checking = state.asked === 'checking';
  const { armed, guard, say } = useArming(state.asked);
  return (
    <>
      <Button
        variant="outline"
        data-arm="without"
        disabled={checking}
        aria-disabled={!armed}
        onClick={guard('without', () => void flow?.withoutLock())}
      >
        {say('without', 'Add without Lock')}
      </Button>
      <Button disabled={checking} onClick={() => void flow?.retry()}>
        {checking && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
        {checking ? 'Checking…' : 'Check again'}
      </Button>
    </>
  );
}
