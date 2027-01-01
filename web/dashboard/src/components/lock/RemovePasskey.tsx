// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { FingerprintIcon } from '@phosphor-icons/react';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import { useLem, useLock } from '@/app-context';
import { Text } from '@/components/sharing/bits';
import { useArming } from '@/lib/arming';
import { same } from '@/lock/codec';
import { passkeys, type PasskeyView } from '@/lock/keeper';
import { passkeyCode } from '@/lock/name';
import { addedAt, called, keeperName, UNKNOWN } from '@/lock/passkey-kind';
import { Busy } from './AddPasskey';
import { useAttempt } from './attempt';
import { KeepAccess } from './KeepAccess';
import { KeepShares, useKeepShares } from './KeepShares';
import { MachineNames, useActive, useNotTaken } from './MachineNames';
import { untold, UNTOLD } from './standing';

// What a Change that cuts others off does besides, in every dialog that makes one.
export const ENDS_TEXT =
  'Open terminals and apps close, in this browser too. Shares, pop-outs and Home Screen apps stop working.';

export function RemovePasskeyDialog({ passkey, close }: { passkey: PasskeyView; close: () => void }) {
  const { lock } = useLem();
  const view = useLock();
  const active = useActive();
  const ids = useMemo(() => active.map((m) => m.machine_id), [active]);
  const keep = useKeepShares();
  const { busy, failed, run } = useAttempt();
  const [signed, setSigned] = useState(false);
  const [code, setCode] = useState('');
  useEffect(() => {
    let live = true;
    void passkeyCode(passkey).then((c) => {
      if (live) setCode(c);
    });
    return () => {
      live = false;
    };
  }, [passkey]);
  // Nothing arms before the code of what goes is there to compare.
  const { armed, guard, say } = useArming(code, busy || signed || code === '');
  const go = async () => {
    const k = (signal: AbortSignal) =>
      lock.change({ remove: passkey.credentialId }, passkeys(signal), active);
    if ((await run(k)) !== 'done') return;
    setSigned(true);
    void keep.run();
  };

  const now = view.passkeys.find((p) => same(p.credentialId, passkey.credentialId));
  const notTaken = useNotTaken();
  const still = [...new Set([...(now?.acceptedBy ?? []), ...notTaken])];
  const gone = now === undefined || now.state === 'removed';
  const [title, text] = !signed
    ? [
        `Remove ${called(passkey)}?`,
        `It will no longer open your machines. ${ENDS_TEXT} Confirm with another of your passkeys.`,
      ]
    : view.lost === 'remove'
      ? ['Passkey not removed', 'Another browser changed your passkeys first. Try again.']
      : untold(view)
        ? [UNTOLD, 'Reload the page to see whether the passkey is removed.']
        : gone
          ? still.length > 0
            ? ['Not removed everywhere yet', 'Some machines are still waiting for the change.']
            : [
                'Passkey removed',
                `You can now delete it from your password manager. It was added on ${addedAt(passkey)}.`,
              ]
          : ['Not removed yet', 'It still opens each machine until that machine has the change.'];
  return (
    <Dialog open role={signed ? 'dialog' : 'alertdialog'} onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
        <DialogDescription role="status">{text}</DialogDescription>
      </DialogHeader>
      <DialogBody className="gap-4">
        {!signed && (
          // What no rename alters, as whoever holds one of the passkeys can sign a rename.
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
            {keeperName(passkey) !== UNKNOWN && (
              <>
                <dt className="text-muted-foreground">Kept by</dt>
                <dd>{keeperName(passkey)}</dd>
              </>
            )}
            <dt className="text-muted-foreground">Added</dt>
            <dd>{addedAt(passkey)}</dd>
            {passkey.was !== '' && (
              <>
                <dt className="text-muted-foreground">Was</dt>
                <dd className="min-w-0">
                  <Text wrap value={passkey.was} />
                </dd>
              </>
            )}
            <dt className="text-muted-foreground">Code</dt>
            <dd className="font-mono [overflow-wrap:anywhere]" data-testid="passkey-code">
              {code}
            </dd>
          </dl>
        )}
        {signed && view.lost !== 'remove' && <MachineNames label="May still open" ids={still} />}
        <KeepShares machineIds={ids} {...keep.props} />
        {signed && <KeepAccess />}
        {busy && <Busy>Waiting for your passkey…</Busy>}
        {failed !== null && (
          <p role="alert" className="text-sm text-red-700">
            {failed}
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        {signed ? (
          <Button onClick={close}>Done</Button>
        ) : (
          <>
            <Button variant="outline" data-autofocus onClick={close}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              data-arm="remove"
              disabled={busy}
              aria-disabled={!armed}
              onClick={guard('remove', () => void go())}
            >
              <FingerprintIcon aria-hidden="true" />
              {say('remove', 'Remove passkey')}
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}
