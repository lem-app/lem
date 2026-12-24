// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useRef, useState } from 'react';
import { useLem } from '@/app-context';
import { LockStop, passkeys, type Outcome, type Passkeys } from '@/lock/keeper';
import { createdPasskey } from '@/lock/passkey';
import { called, defaultName } from '@/lock/passkey-kind';
import type { Passkey } from '@/lock/statements';
import { useAttempt } from './attempt';
import { passkeyName } from './passkey-name';

export type Created = { passkey: Passkey; name: string } | 'there' | 'none' | 'unusable' | null;

/** A passkey made at one press, and confirmed at the next by one that is there already. Whatever ends it
 * between the two, Lock hears that the person is done with it. sign: that one touch. */
export function useNewPasskey(
  here: boolean,
  sign: (made: Passkey, k: Pick<Passkeys, 'touch'>) => Promise<Outcome>,
) {
  const { lock, session } = useLem();
  const { busy, failed, run, stop } = useAttempt();
  const made = useRef<Uint8Array | null>(null);
  const asking = useRef(false);
  const gone = useRef(false);
  // Whether there was one and nothing signed has it in.
  const [leave] = useState(() => (): boolean => {
    const id = made.current;
    made.current = null;
    return id !== null && lock.leave(id);
  });
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      if (!asking.current) leave();
    };
  }, [leave]);

  const press = async (ask: (signal: AbortSignal) => Promise<Outcome>): Promise<Outcome | null> => {
    asking.current = true;
    const out = await run(ask);
    asking.current = false;
    if (!gone.current) return out;
    leave();
    return null;
  };

  // Null where the attempt says why itself.
  const create = async (): Promise<Created> => {
    let is: Created = null;
    await press(async (signal) => {
      let created;
      try {
        created = await passkeys(signal).create(lock.newPasskey(passkeyName(session.user), here));
      } catch (e) {
        if (!(e instanceof DOMException)) throw e;
        if (e.name === 'NotSupportedError') return 'unsupported';
        is = e.name === 'InvalidStateError' ? 'there' : 'none';
        return 'declined';
      }
      const id = new Uint8Array(created.rawId);
      await lock.made(id, here || created.authenticatorAttachment === 'platform');
      made.current = id;
      try {
        if (!lock.view.trusted && created.authenticatorAttachment === 'platform')
          throw new LockStop('refused');
        const passkey = createdPasskey(created, Math.floor(Date.now() / 1000));
        is = { passkey, name: await defaultName(passkey, created, lock.view.passkeys.map(called)) };
      } catch {
        leave();
        is = 'unusable';
        return 'declined';
      }
      return 'done';
    });
    return is;
  };

  const confirm = (passkey: Passkey) => press((signal) => sign(passkey, passkeys(signal)));

  return { busy, failed, create, confirm, leave, stop, pressing: () => asking.current };
}
