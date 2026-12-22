// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Signing out the other browsers while Lock is on. The Change comes first: it is what the machines go
// by. Ending the sign-ins after it is the control plane's part, and it may refuse or lie about it.

import { FingerprintIcon } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';
import { useLem, useLock } from '@/app-context';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useArming } from '@/lib/arming';
import { passkeys, type Standing } from '@/lock/keeper';
import { Busy } from './AddPasskey';
import { useAttempt } from './attempt';
import { KeepShares, useKeepShares } from './KeepShares';
import { MachineNames, useActive, useLockRows } from './MachineNames';
import { ENDS_TEXT } from './RemovePasskey';

const LETS_IN: ReadonlySet<Standing> = new Set(['behind', 'joining', 'fork', 'key', 'unknown']);

type Accounts = 'ending' | 'ended' | 'failed';

export function SignOutOthersDialog({ close, onEnded }: { close: () => void; onEnded: () => void }) {
  const { api, lock } = useLem();
  const view = useLock();
  const active = useActive();
  const ids = useMemo(() => active.map((m) => m.machine_id), [active]);
  const keep = useKeepShares();
  const { busy, failed, run } = useAttempt();
  // Null until the Change is signed.
  const [accounts, setAccounts] = useState<Accounts | null>(null);
  const signed = accounts !== null;
  const { armed, guard, say } = useArming('', busy || signed);

  const end = async () => {
    setAccounts('ending');
    try {
      await api.logoutOthers();
      setAccounts('ended');
      onEnded();
    } catch {
      setAccounts('failed');
    }
  };
  const go = async () => {
    const k = (signal: AbortSignal) => lock.change({ signOut: true }, passkeys(signal), active);
    if ((await run(k)) !== 'done') return;
    void keep.run();
    await end();
  };

  // Whatever has not signed that it took it may still let them in, and one that is silent has only said
  // where it stood before.
  const behind = useLockRows()
    .filter((r) => LETS_IN.has(r.stands) || (r.stands === 'locked' && !view.machines.get(r.id)?.reached))
    .map((r) => r.id);
  const [title, text] = !signed
    ? [
        'Sign out other browsers?',
        `Each needs a sign-in and a passkey to open your machines again. ${ENDS_TEXT}`,
      ]
    : view.lost === 'signOut'
      ? ['Other browsers not locked out', 'Another browser changed your passkeys first. Try again.']
      : view.pending === 'signOut'
        ? ['Waiting for a machine', 'Other browsers can open your machines until each has taken the change.']
        : behind.length > 0
          ? ['Not everywhere yet', 'Some machines have not taken the change.']
          : ['Other browsers locked out', 'They need a sign-in and a passkey from now on.'];
  return (
    <Dialog open role={signed ? 'dialog' : 'alertdialog'} onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription role="status">{text}</DialogDescription>
      </DialogHeader>
      <DialogBody className="gap-4">
        {signed && view.lost !== 'signOut' && view.pending === null && behind.length > 0 && (
          <p className="text-sm">
            They may still open <MachineNames ids={behind} />.
          </p>
        )}
        <KeepShares machineIds={ids} {...keep.props} />
        {busy && <Busy>Waiting for your passkey…</Busy>}
        {accounts === 'ending' && <Busy>Ending their sign-ins…</Busy>}
        {(failed !== null || accounts === 'failed') && (
          <p role="alert" className="text-sm text-red-700">
            {failed ?? 'The other browsers are still signed in to your account.'}
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        {!signed && (
          <>
            <Button variant="outline" data-autofocus onClick={close}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              data-arm="sign-out"
              disabled={busy}
              aria-disabled={!armed}
              onClick={guard('sign-out', () => void go())}
            >
              <FingerprintIcon aria-hidden="true" />
              {say('sign-out', 'Sign out others')}
            </Button>
          </>
        )}
        {accounts === 'failed' && (
          <Button variant="outline" onClick={() => void end()}>
            Try again
          </Button>
        )}
        {signed && <Button onClick={close}>Done</Button>}
      </DialogFooter>
    </Dialog>
  );
}
