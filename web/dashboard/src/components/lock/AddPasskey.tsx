// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon, FingerprintIcon, KeyIcon } from '@phosphor-icons/react';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { useEffect, useRef, useState } from 'react';
import { useLem, useLock } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { same } from '@/lock/codec';
import { passkeys } from '@/lock/keeper';
import { createdPasskey } from '@/lock/passkey';
import type { Passkey } from '@/lock/statements';
import { OUTCOME_TEXT, useAttempt } from './attempt';
import { MachineNames, useActive, useNotTaken } from './MachineNames';
import { Failed, Unverified, useUnverified, VERIFY_FIRST } from './VerifyMachine';
import { passkeyName } from './passkey-name';

const MOST = 8;

export const ADD_TEXT = {
  full: `There are ${MOST} passkeys already, the most there can be. Remove one first.`,
  here: 'This device already has one of your passkeys. Choose another device to make one on.',
  unusable: 'Lem cannot use the passkey this device made. Choose another device.',
  lost: 'Another browser changed your passkeys first, so this one was not added. Try again.',
} as const;

// Tells the password manager that Lem does not know this passkey, so that it is not offered later.
// Where the browser cannot, the person can delete it.
function signalUnknown(rpId: string, credentialId: Uint8Array): void {
  type Signal = (o: { rpId: string; credentialId: string }) => Promise<void>;
  const c = globalThis.PublicKeyCredential as { signalUnknownCredential?: Signal } | undefined;
  c?.signalUnknownCredential?.({ rpId, credentialId: encodeBase64Url(credentialId) }).catch(() => {});
}

type Step =
  | { s: 'checking' }
  // silent: no machine this browser believes has answered.
  | { s: 'stopped'; why: string; silent?: true }
  | { s: 'ready' }
  // The passkey is made, and none of the present ones has signed for it.
  | { s: 'made' }
  | { s: 'signed' };

interface Made {
  rpId: string;
  passkey: Passkey;
  // A signed statement with it in may have left this browser: a machine may have taken it, so it is no
  // longer for this page to call it unknown.
  sent: boolean;
}

export function AddPasskeyDialog({ close }: { close: () => void }) {
  const { lock, session } = useLem();
  const view = useLock();
  const inv = useInventory();
  const active = useActive();
  const [step, setStep] = useState<Step>({ s: 'checking' });
  const [note, setNote] = useState<string | null>(null);
  const unverified = useUnverified();
  const { busy, failed, outcome, run } = useAttempt();
  const machines = useRef(active);
  machines.current = active;

  // A passkey added elsewhere has to be known first: the device that holds it would put the new one in
  // its place.
  const checking = step.s === 'checking' && inv.machines.state !== 'loading';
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
        if (found !== 'locked') return show({ s: 'stopped', why: OUTCOME_TEXT['no-machine'], silent: true });
        const n = lock.view.passkeys.filter((p) => p.state === 'in').length;
        show(n >= MOST ? { s: 'stopped', why: ADD_TEXT.full } : { s: 'ready' });
      },
      () => show({ s: 'stopped', why: OUTCOME_TEXT['no-machine'], silent: true }),
    );
    return () => {
      live = false;
    };
  }, [checking, lock]);

  // One of them was verified, so there may be an answer now. By the view: it changes before the dialog that
  // did it has heard so, and takes that dialog off the screen.
  const silent = step.s === 'stopped' && step.silent === true;
  const count = unverified.length;
  const were = useRef(count);
  useEffect(() => {
    if (silent && count < were.current) setStep({ s: 'checking' });
    were.current = count;
  }, [silent, count]);

  const made = useRef<Made | null>(null);
  const asking = useRef(false);
  const gone = useRef(false);
  const [drop] = useState(() => () => {
    const m = made.current;
    if (m === null || m.sent || asking.current) return;
    made.current = null;
    signalUnknown(m.rpId, m.passkey.credentialId);
  });
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      drop();
    };
  }, [drop]);

  const go = async () => {
    asking.current = true;
    setNote(null);
    const out = await run(async (signal) => {
      const k = passkeys(signal);
      let m = made.current;
      if (m === null) {
        const options = lock.newPasskey(passkeyName(session.user));
        const rpId = options.rp.id ?? location.hostname;
        let created;
        try {
          created = await k.create(options);
        } catch (e) {
          if (!(e instanceof DOMException)) throw e;
          if (e.name === 'NotSupportedError') return 'unsupported';
          if (e.name === 'InvalidStateError') setNote(ADD_TEXT.here);
          return 'declined';
        }
        try {
          m = { rpId, passkey: createdPasskey(created, Math.floor(Date.now() / 1000)), sent: false };
        } catch {
          signalUnknown(rpId, new Uint8Array(created.rawId));
          setNote(ADD_TEXT.unusable);
          return 'declined';
        }
        made.current = m;
        setStep({ s: 'made' });
        if (signal.aborted) return 'declined';
      }
      // It stays so if this throws, for then nobody can say how far it came.
      m.sent = true;
      const o = await lock.change({ add: m.passkey }, k, machines.current);
      m.sent = o === 'done' || o === 'lost';
      return o;
    });
    asking.current = false;
    if (out === 'done') setStep({ s: 'signed' });
    if (out === 'lost') setStep({ s: 'stopped', why: ADD_TEXT.lost });
    if (gone.current) drop();
  };

  const isMade = step.s === 'made';
  const { armed, guard, say } = useArming(step.s, busy || (step.s !== 'ready' && !isMade));

  if (step.s === 'signed') {
    const id = made.current?.passkey.credentialId;
    const isIn = view.passkeys.some((p) => p.state === 'in' && id !== undefined && same(p.credentialId, id));
    return <Signed is={isIn ? 'in' : view.lost === 'add' ? 'lost' : 'waiting'} close={close} />;
  }
  const verify = silent && count > 0;
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>{isMade ? 'Passkey made' : 'Add passkey'}</DialogTitle>
        <DialogDescription role="status">
          {isMade
            ? 'Now use a passkey you had before. The new one opens nothing until then.'
            : 'Make one on this device, a phone or a security key. Then confirm it with a passkey you have.'}
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        {step.s === 'checking' && <Busy>Asking your machines…</Busy>}
        {busy && <Busy>Waiting for your passkey…</Busy>}
        {step.s === 'stopped' && <Alert variant="warning">{verify ? VERIFY_FIRST : step.why}</Alert>}
        {verify && <Unverified rows={unverified} />}
        {step.s !== 'stopped' && <Failed failed={note ?? failed} outcome={outcome} />}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={close}>
          Cancel
        </Button>
        {step.s === 'stopped' ? (
          <Button
            onClick={() => {
              if (inv.machines.state === 'error') void inv.reload();
              made.current = null;
              setStep({ s: 'checking' });
            }}
          >
            Try again
          </Button>
        ) : (
          <Button
            data-arm="passkey"
            disabled={busy || step.s === 'checking'}
            aria-disabled={!armed}
            onClick={guard('passkey', () => void go())}
          >
            {isMade ? <FingerprintIcon aria-hidden="true" /> : <KeyIcon aria-hidden="true" />}
            {say('passkey', isMade ? 'Use passkey' : 'Create passkey')}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}

const SIGNED = {
  in: ['Passkey added', 'It opens your machines from now on.'],
  waiting: ['Passkey not added yet', 'It counts once one of your machines has taken it.'],
  lost: ['Passkey not added', ADD_TEXT.lost],
} as const;

function Signed({ is, close }: { is: keyof typeof SIGNED; close: () => void }) {
  const [title, text] = SIGNED[is];
  const notTaken = useNotTaken();
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription role="status">{text}</DialogDescription>
      </DialogHeader>
      {is === 'waiting' && notTaken.length > 0 && (
        <DialogBody>
          <MachineNames label="Not taken by" ids={notTaken} />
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
