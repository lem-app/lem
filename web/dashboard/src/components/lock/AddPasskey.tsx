// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, FingerprintIcon, KeyIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert } from '@lem/design-system/react/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import { useLem, useLock } from '@/app-context';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { same } from '@/lock/codec';
import { MOST, type LockView } from '@/lock/keeper';
import { tidyLabel } from '@/lock/label';
import type { Passkey } from '@/lock/statements';
import { failure, OUTCOME_TEXT } from './attempt';
import { MachineNames, useActive, useNotTaken } from './MachineNames';
import { OwnDeviceQuestion, useOwnDevice } from './OwnDevice';
import { useNewPasskey } from './new-passkey';
import { canBeCalled, PasskeyNameField } from './PasskeyName';

export const ADD_TEXT = {
  full: `There are ${MOST} passkeys already, the most there can be. Remove one first.`,
  there: 'This device already has one of your passkeys.',
  other: 'This device already has one of your passkeys. Choose another device to create one on.',
  none: 'No passkey was created.',
  unusable: 'Lem cannot use the passkey this device created.',
  lost: 'Another browser changed your passkeys first, so this one was not added. Try again.',
} as const;

const MADE = 'Now confirm with a passkey you already had. The new one opens nothing until then.';
const READY = {
  here: 'Create one on this device. Then confirm with a passkey you already have.',
  any: 'Create one on this device, a phone or a security key. Then confirm with a passkey you already have.',
  elsewhere: 'Create one on a phone or a security key. Then confirm with a passkey you already have.',
} as const;

const canName = ({ names: n }: LockView) => n.waitsFor.length === 0 && !n.away;

type Step =
  | { s: 'checking' }
  // over: trying again would come to the same.
  | { s: 'stopped'; why: string; over?: boolean }
  | { s: 'ready' }
  // The passkey is made, and none of the present ones has signed for it.
  | { s: 'made'; passkey: Passkey }
  | { s: 'signed'; id: Uint8Array }
  // It was made, and nothing signed has it in.
  | { s: 'left' };

export function AddPasskeyDialog({ here = false, close }: { here?: boolean; close: () => void }) {
  const { lock } = useLem();
  const view = useLock();
  const inv = useInventory();
  const active = useActive();
  const own = useOwnDevice('add-passkey');
  const [step, setStep] = useState<Step>({ s: 'checking' });
  const [note, setNote] = useState<string | null>(null);
  const [name, setName] = useState('');
  const names = canName(view);
  const machines = useRef(active);
  machines.current = active;
  const { busy, failed, create, confirm, leave, stop, pressing } = useNewPasskey(here, (made, k) =>
    lock.change({ add: made, name: names ? tidyLabel(name) : '' }, k, machines.current),
  );

  // A passkey added elsewhere has to be known first: the device that holds it would put the new one in
  // its place.
  const checking = step.s === 'checking' && !own.asks && inv.machines.state !== 'loading';
  useEffect(() => {
    if (!checking) return;
    let live = true;
    const show = (s: Step) => {
      if (live) setStep(s);
    };
    if (lock.view.pending !== null) return show({ s: 'stopped', why: OUTCOME_TEXT.pending });
    lock.look(machines.current).then(
      (found) => {
        // Only a machine that answered just now says that the list is not old.
        if (found !== 'locked') return show({ s: 'stopped', why: OUTCOME_TEXT['no-machine'] });
        const n = lock.view.passkeys.filter((p) => p.state === 'in').length;
        show(n >= MOST ? { s: 'stopped', why: ADD_TEXT.full } : { s: 'ready' });
      },
      (e: unknown) => show({ s: 'stopped', why: failure(e) }),
    );
    return () => {
      live = false;
    };
  }, [checking, lock]);

  const leaving = useRef(false);
  const cancel = () => {
    if (step.s !== 'made' || leaving.current) return close();
    // The words for it depend on how this press ends: what it signed may be on its way already.
    if (pressing()) {
      leaving.current = true;
      return stop();
    }
    if (leave()) setStep({ s: 'left' });
    else close();
  };

  const make = async () => {
    setNote(null);
    const made = await create();
    if (made === 'there' && here) {
      lock.answered('here');
      setStep({ s: 'stopped', why: ADD_TEXT.there, over: true });
    } else if (made === 'there') setNote(ADD_TEXT.other);
    else if (made === 'unusable')
      setNote(here ? ADD_TEXT.unusable : `${ADD_TEXT.unusable} Choose another device.`);
    else if (made === 'none') setNote(ADD_TEXT.none);
    else if (made !== null) {
      setName(made.name);
      setStep({ s: 'made', passkey: made.passkey });
    }
  };

  const add = async (passkey: Passkey) => {
    const out = await confirm(passkey);
    if (out === 'done') setStep({ s: 'signed', id: passkey.credentialId });
    else if (out === 'lost') {
      leave();
      setStep({ s: 'stopped', why: ADD_TEXT.lost });
    } else if (leaving.current) {
      leaving.current = false;
      cancel();
    }
  };

  const isMade = step.s === 'made';
  const { armed, guard, say } = useArming(step.s, busy || (step.s !== 'ready' && !isMade));

  const early = step.s === 'checking' || step.s === 'stopped' || step.s === 'ready';
  if (early && !busy && own.asks) return <OwnDeviceQuestion own={own} close={close} />;
  if (step.s === 'signed') {
    const isIn = view.passkeys.some((p) => p.state === 'in' && same(p.credentialId, step.id));
    return <Ended is={isIn ? 'in' : view.lost === 'add' ? 'lost' : 'waiting'} close={close} />;
  }
  if (step.s === 'left') return <Ended is="left" close={close} />;
  const trouble = step.s === 'stopped' ? null : (note ?? failed);
  const isOver = step.s === 'stopped' && step.over === true;
  return (
    <Dialog open onOpenChange={(o) => !o && cancel()}>
      <DialogHeader>
        <DialogTitle>{isMade ? 'Passkey created' : 'Add passkey'}</DialogTitle>
        {!isOver && (
          <DialogDescription role="status">
            {isMade ? MADE : READY[here ? 'here' : view.trusted ? 'any' : 'elsewhere']}
          </DialogDescription>
        )}
      </DialogHeader>
      <DialogBody>
        {isMade && names && (
          <PasskeyNameField value={name} passkeys={view.passkeys} disabled={busy} onChange={setName} />
        )}
        {step.s === 'checking' && <Busy>Checking your machines…</Busy>}
        {busy && <Busy>Waiting for your passkey…</Busy>}
        {step.s === 'stopped' && <Alert variant="warning">{step.why}</Alert>}
        {trouble !== null && (
          <p role="alert" className="text-sm text-red-700">
            {trouble}
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant={isOver ? 'default' : 'outline'} onClick={cancel}>
          {isOver ? 'Close' : 'Cancel'}
        </Button>
        {step.s === 'stopped' && !isOver && (
          <Button
            onClick={() => {
              if (inv.machines.state === 'error') void inv.reload();
              setStep({ s: 'checking' });
            }}
          >
            Try again
          </Button>
        )}
        {step.s !== 'stopped' && (
          <Button
            data-arm="passkey"
            disabled={busy || step.s === 'checking' || (isMade && names && !canBeCalled(name, view.passkeys))}
            aria-disabled={!armed}
            onClick={guard('passkey', () => void (step.s === 'made' ? add(step.passkey) : make()))}
          >
            {isMade ? <FingerprintIcon aria-hidden="true" /> : <KeyIcon aria-hidden="true" />}
            {say('passkey', isMade ? 'Use passkey' : 'Create passkey')}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}

const ENDED = {
  in: ['Passkey added', 'It opens your machines from now on.'],
  waiting: ['Passkey not added yet', 'It works as soon as one of your machines has it.'],
  lost: ['Passkey not added', ADD_TEXT.lost],
  left: [
    'Passkey not added',
    'The one you just created opens nothing. You can delete it from your password manager.',
  ],
} as const;

function Ended({ is, close }: { is: keyof typeof ENDED; close: () => void }) {
  const [title, text] = ENDED[is];
  const notTaken = useNotTaken();
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription role="status">{text}</DialogDescription>
      </DialogHeader>
      {is === 'waiting' && notTaken.length > 0 && (
        <DialogBody>
          <MachineNames label="Waiting for" ids={notTaken} />
        </DialogBody>
      )}
      <DialogFooter>
        <Button onClick={close}>Done</Button>
      </DialogFooter>
    </Dialog>
  );
}

export function Busy({ children }: { children: string }) {
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
      <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
      {children}
    </p>
  );
}
