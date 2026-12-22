// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Apart from the rest, for a tab of its own loads this and nothing else of Lock's dashboard half.

// Why the page goes no further with a machine. Each has fixed words, and what a person can do.
export type Stop =
  // This browser needs a touch: the unlock card.
  | 'unlock'
  // No reason to believe the machine's key: neither a pin nor an endorsement.
  | 'key'
  // The machine has not taken the latest Changes, and did not take them now.
  | 'behind'
  // The machine and this browser each hold a Change that the other cannot take.
  | 'fork'
  // The machine has another lock than this browser. Where that is a newer one of the owner's, unlock()
  // with this machine's ID goes over to it.
  | 'other'
  // This browser knows a lock of another account, and none of the one that is signed in: the control
  // plane may have named another account to get past it. accept() is the person's word that it is meant.
  | 'account'
  | 'clock'
  // Lock was taken off at the machine itself, which takes no lock again until it is added anew.
  | 'ended'
  | 'unreadable'
  | 'unwritable'
  // No answer the machine signed.
  | 'silent'
  // The control plane takes no more requests for now. It says nothing of the machine.
  | 'busy'
  | 'refused'
  // This browser knows a lock and cannot read what it kept of it. That is never "no lock".
  | 'storage';

export const STOP_TEXT: Record<Stop, string> = {
  unlock: 'Unlock this browser first.',
  key: 'This browser cannot tell whether this is your machine. Open it from a browser that has opened it before, then try again.',
  behind: 'This machine has not taken your latest passkeys yet.',
  fork: 'This machine took other changes to your passkeys. Run lem unlock in a terminal on it.',
  other: 'This machine is locked with other passkeys.',
  account: 'This browser is locked for another account.',
  clock: "This machine's clock and this browser's disagree. Set the right time on both, then try again.",
  ended:
    'Lock was taken off at this machine. To lock it again, remove it and add it again from this browser.',
  unreadable: 'This machine cannot read its lock. Run lem unlock in a terminal on it.',
  unwritable: "This machine's disk is full or failing. It lets you in again once that is put right.",
  silent: 'No answer from the machine.',
  busy: 'Too many requests at once. Try again in a moment.',
  refused: 'The machine refused.',
  storage: 'This browser cannot read what it keeps for Lock. Reload the page, then try again.',
};

export class LockStop extends Error {
  // sent: what was asked for had gone out already, and only the machine could say that it did not do it.
  constructor(
    readonly what: Stop,
    readonly sent = false,
  ) {
    super(sent ? `${STOP_TEXT[what]} It may or may not have done this: check first.` : STOP_TEXT[what]);
    this.name = 'LockStop';
  }
}
