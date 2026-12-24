// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// One press that may raise the browser's passkey dialog, and how it ended.

import { useCallback, useEffect, useRef, useState } from 'react';
import { LockStop, type Outcome } from '@/lock/keeper';

export const OUTCOME_TEXT: Record<Exclude<Outcome, 'done'>, string> = {
  declined: 'No passkey was used.',
  'not-made': 'No passkey was created.',
  'no-screen-lock': 'This device needs a screen lock or PIN first. Set one, then try again.',
  'other-passkey': 'That passkey is for a different lock. Try again.',
  elsewhere:
    "No passkey was used. This lock's passkey works only where it was created. Unlock there and add another.",
  again: 'Use your passkey once more.',
  removed: 'That passkey was removed from Lock. Choose a different one.',
  unsupported: 'This browser cannot use passkeys. Open Lem in another browser.',
  lost: 'Another change to Lock was made first. Check what there is now, then try again.',
  pending: 'An earlier change to Lock is still on its way to your machines. Try again once one is online.',
  'no-machine': 'Your machines are offline. One of them has to be online.',
  locked: 'Lock is on already. Use your passkey instead.',
  'needs-unlock': 'Use your passkey first.',
  'no-passkey-stays': 'Add another passkey first.',
  'no-names': 'The machines that know the names are offline. Try again once one is online.',
};

// No machine has them, and whether another browser does nobody can say.
export const NO_NAMES_LEFT =
  'No machine in your list has the passkey names. In a browser that still shows them, verify a machine. Without one, they are lost.';

export const FAILED = 'That did not work. Try again.';

// Lock's own stops have words of their own; any other error gives no detail away.
export const failure = (e: unknown): string => (e instanceof LockStop ? e.message : FAILED);

export interface Attempt {
  busy: boolean;
  failed: string | null;
  // How the last one ended, for a screen that has more to offer than the words. Null for one that threw.
  outcome: Outcome | null;
  // Null when it threw, or when one is under way: a second dialog would close the first.
  // A press that ends with more to tell than 'done' gives that instead.
  run: <T extends Outcome | object>(ask: (signal: AbortSignal) => Promise<T>) => Promise<T | null>;
  stop: () => void;
}

// How a press ended elsewhere, for the screen that takes over from there.
export type Ended = Pick<Attempt, 'failed' | 'outcome'>;

export function useAttempt(last: Ended = { failed: null, outcome: null }): Attempt {
  const now = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(last.failed);
  const [outcome, setOutcome] = useState(last.outcome);
  const stop = useCallback(() => now.current?.abort(), []);
  // The browser's dialog must not outlive the words that say what it is for.
  useEffect(() => stop, [stop]);
  const run = useCallback(async <T extends Outcome | object>(ask: (signal: AbortSignal) => Promise<T>) => {
    if (now.current !== null) return null;
    const c = new AbortController();
    now.current = c;
    setBusy(true);
    setFailed(null);
    setOutcome(null);
    try {
      // Called before anything is awaited: a browser takes the dialog only from the press itself.
      const out = await ask(c.signal);
      const ended: Outcome | object = out;
      const how = typeof ended === 'object' ? 'done' : ended;
      setOutcome(how);
      if (how !== 'done') setFailed(OUTCOME_TEXT[how]);
      return out;
    } catch (e) {
      setFailed(failure(e));
      return null;
    } finally {
      now.current = null;
      setBusy(false);
    }
  }, []);
  return { busy, failed, outcome, run, stop };
}
