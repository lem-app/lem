// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { FingerprintIcon } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';
import { useLem, useLock } from '@/app-context';
import { RenameForm } from '@/components/dialogs/RenameDialog';
import { machineUp } from '@/lib/resource-status';
import { same } from '@/lock/codec';
import { passkeys, type PasskeyView } from '@/lock/keeper';
import { tidyLabel } from '@/lock/label';
import { failure, NO_NAMES_LEFT, OUTCOME_TEXT } from './attempt';
import { MachineNames, useActive } from './MachineNames';
import { nameProblem } from './PasskeyName';

const REMOVED = 'This passkey was removed.';

export function RenamePasskeyDialog({ passkey, close }: { passkey: PasskeyView; close: () => void }) {
  const { lock } = useLem();
  const view = useLock();
  const active = useActive();
  const isIt = (p: PasskeyView) => same(p.credentialId, passkey.credentialId) && p.state !== 'removed';
  const now = view.passkeys.find(isIt);

  // A machine updated since it was last heard says so only when it is asked.
  const machines = useRef(active);
  useEffect(() => {
    lock.look(machines.current).catch(() => {});
  }, [lock]);
  // The browser's dialog must not outlive this one.
  const press = useRef<AbortController | null>(null);
  useEffect(() => () => press.current?.abort(), []);

  const save = async (typed: string): Promise<string | null> => {
    press.current = new AbortController();
    try {
      const out = await lock.change(
        { rename: passkey.credentialId, name: tidyLabel(typed) },
        passkeys(press.current.signal),
        active,
      );
      if (out === 'done') return null;
      if (out === 'lost') return 'Another browser changed your passkeys first. Try again.';
      return out === 'removed' && !lock.view.passkeys.some(isIt) ? REMOVED : OUTCOME_TEXT[out];
    } catch (e) {
      return failure(e);
    }
  };

  const { waitsFor, away } = view.names;
  const up = waitsFor.filter((id) => active.some((m) => m.machine_id === id && machineUp(m)));
  const blocked =
    now === undefined ? (
      REMOVED
    ) : waitsFor.length > 0 ? (
      <span className="flex flex-col gap-2">
        <MachineNames label="Update these machines first." ids={up} />
        <MachineNames label="Waiting for" ids={waitsFor.filter((id) => !up.includes(id))} />
      </span>
    ) : away === null ? null : away === 'none' ? (
      NO_NAMES_LEFT
    ) : (
      OUTCOME_TEXT['no-names']
    );

  return (
    <RenameForm
      title="Rename passkey"
      description="Confirm with one of your passkeys."
      current={(now ?? passkey).name}
      blocked={blocked}
      clash={(name) =>
        nameProblem(
          name,
          view.passkeys.filter((p) => !isIt(p)),
        )
      }
      save={save}
      close={close}
      asks={{ icon: <FingerprintIcon aria-hidden="true" />, waiting: 'Waiting for your passkey…' }}
    />
  );
}
