// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Signing out the other browsers while Lock is on. The Change comes first: it is what the machines go
// by. Ending the sign-ins after it is the control plane's part, and it may refuse or lie about it.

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
import { stepUpUrl } from '@/api/client';
import { settingsPath } from '@/lib/settings-pages';
import { leavePage, problemCode } from '@/lib/sharing';
import { useLem, useLock } from '@/app-context';
import { useArming } from '@/lib/arming';
import { passkeys } from '@/lock/keeper';
import { Busy } from './AddPasskey';
import { useAttempt } from './attempt';
import { KeepAccess } from './KeepAccess';
import { KeepShares, useKeepShares } from './KeepShares';
import { MachineNames, useActive, useNotTaken } from './MachineNames';
import { untold, UNTOLD } from './standing';
import { ENDS_TEXT } from './RemovePasskey';

type Accounts = 'ending' | 'ended' | 'failed' | 'stale';

// How old the word on the last sign-in may be. The control plane tells only whether it is recent.
const FRESH_MS = 60_000;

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
  const ending = accounts === 'ending';
  // Null until the control plane has answered, or has failed to: the Change on the machines is what counts,
  // and goes on without its word.
  const [fresh, setFresh] = useState<boolean | null>(null);
  // Asked ahead of the press: a browser takes the passkey dialog only from the press itself, and a touch
  // must not be spent on what then asks for a sign-in.
  useEffect(() => {
    if (signed) return;
    let live = true;
    const ask = () =>
      void api.me().then(
        (me) => live && setFresh(me?.step_up_fresh !== false),
        () => live && setFresh((f) => f ?? true),
      );
    ask();
    const again = setInterval(ask, FRESH_MS);
    return () => {
      live = false;
      clearInterval(again);
    };
  }, [api, signed]);
  const signIn = !signed && !busy && fresh === false;
  const { armed, guard, say } = useArming('', busy || signed || fresh !== true);

  const end = async () => {
    setAccounts('ending');
    try {
      await api.logoutOthers();
      setAccounts('ended');
      onEnded();
    } catch (e) {
      setAccounts(problemCode(e) === 'reauth_required' ? 'stale' : 'failed');
    }
  };
  const go = async () => {
    const k = (signal: AbortSignal) => lock.change({ signOut: true }, passkeys(signal), active);
    if ((await run(k)) !== 'done') return;
    void keep.run();
    await end();
  };

  // Its page again after the sign-in.
  const again = () => leavePage.to(stepUpUrl(settingsPath('security')));

  const open = useNotTaken(true);
  const [title, text] = signIn
    ? ['Sign in again first', 'Then press “Sign out other browsers” once more.']
    : !signed
      ? [
          'Sign out other browsers?',
          `This ends your other sign-ins, and every other browser needs your passkey again. ${ENDS_TEXT} Confirm with your passkey.`,
        ]
      : view.lost === 'signOut'
        ? [
            'Other browsers do not need your passkey yet',
            'Another browser changed your passkeys first. Try again.',
          ]
        : untold(view)
          ? [UNTOLD, 'Reload the page to see which machines have the change.']
          : view.pending === 'signOut'
            ? [
                'Waiting for your machines',
                'Other browsers can still open each machine until it has the change.',
              ]
            : open.length > 0
              ? ['Not everywhere yet', 'Some machines are not locked, or are still waiting for the change.']
              : [
                  'Other browsers need your passkey again',
                  accounts === 'ended'
                    ? 'Your other sign-ins have ended, and those browsers cannot open your machines without it.'
                    : 'They cannot open your machines without it.',
                ];
  return (
    <Dialog open role={signed ? 'dialog' : 'alertdialog'} onOpenChange={(o) => !o && !ending && close()}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription role="status">{text}</DialogDescription>
      </DialogHeader>
      <DialogBody className="gap-4">
        {signed && view.lost !== 'signOut' && <MachineNames label="May still open" ids={open} />}
        {!signIn && <KeepShares machineIds={ids} {...keep.props} />}
        {signed && !ending && <KeepAccess />}
        {busy && <Busy>Waiting for your passkey…</Busy>}
        {ending && <Busy>Ending their sign-ins…</Busy>}
        {(failed !== null || accounts === 'failed' || accounts === 'stale') && (
          <p role="alert" className="text-sm text-red-700">
            {failed ?? 'The other browsers are still signed in to your account.'}
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        {signIn && (
          <>
            <Button variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button onClick={again}>Sign in again</Button>
          </>
        )}
        {!signed && !signIn && (
          <>
            <Button variant="outline" data-autofocus onClick={close}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              data-arm="sign-out"
              disabled={busy || fresh === null}
              aria-disabled={!armed}
              onClick={guard('sign-out', () => void go())}
            >
              <FingerprintIcon aria-hidden="true" />
              {say('sign-out', 'Sign out others')}
            </Button>
          </>
        )}
        {accounts === 'stale' && (
          <Button variant="outline" onClick={again}>
            Sign in again
          </Button>
        )}
        {accounts === 'failed' && (
          <Button variant="outline" onClick={() => void end()}>
            Try again
          </Button>
        )}
        {signed && (
          <Button disabled={ending} onClick={close}>
            Done
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
