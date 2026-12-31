// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Apart from the rest, for a tab of its own loads this and nothing else of Lock's dashboard half.

// Why the page goes no further with a machine. Each has fixed words, and what a person can do.
export type Stop =
  // This browser needs a touch: the unlock card.
  | 'unlock'
  // It answers, or is named, with another key than the one this browser knows it by.
  | 'identity'
  // Offered as a share, or under this account, though this browser knows it as an account's own that signed
  // in here: the way round what is known of it.
  | 'owner'
  // It has the lock and does not go along with what this browser holds of it: it took other Changes, does
  // not take these, or cannot read or write its own.
  | 'stuck'
  // This browser knows a lock of another account, and none of the one that is signed in: the control
  // plane may have named another account to get past it. accept() is the person's word that it is meant.
  | 'account'
  | 'clock'
  // Lock was taken off at the machine itself, which takes no lock again until it is added anew.
  | 'ended'
  // Its engine is from before Lock.
  | 'old'
  // No answer the machine signed.
  | 'silent'
  // The control plane takes no more requests for now. It says nothing of the machine.
  | 'busy'
  | 'refused'
  // A tab of its own whose pass has ended, by what it was given itself.
  | 'over'
  // This browser knows a lock and cannot read what it kept of it. That is never "no lock".
  | 'storage'
  // It cannot, as a later release wrote it. The page that is open may be the older one.
  | 'newer'
  // The passkey did its part, and what came of it could not be written here.
  | 'unsaved';

// The stops that a press in a card of the dashboard's own can end.
export type CardStop = Extract<Stop, 'unlock' | 'account'>;

export const cardStop = ({ lock }: { lock?: Stop }): CardStop | null =>
  lock === 'unlock' || lock === 'account' ? lock : null;

export const STOP_TEXT: Record<Stop, string> = {
  unlock: 'Use your passkey first.',
  identity: "This machine's identity doesn't match. Verify it in Settings, under Lock.",
  owner: "This browser knows this machine from its owner's account. Open it from there.",
  stuck: 'This machine cannot use your lock. Remove it, then add it again.',
  account: 'This browser is set up for a different Lem account.',
  clock: "This machine's clock and this browser's disagree. Set the right time on both, then try again.",
  ended: 'Lock was turned off at this machine. To lock it again, remove it and add it again.',
  old: 'Update Lem Engine on this machine first.',
  silent: 'No answer from the machine.',
  busy: 'Too many requests at once. Try again in a moment.',
  refused: 'The machine refused.',
  over: "This tab's access has ended.",
  storage: 'This browser cannot read its Lock data. Reload the page, then try again.',
  newer: "This browser's Lock data is from a newer Lem. Reload the page.",
  unsaved: 'Your passkey worked, but this browser could not save that. Reload the page, then try again.',
};

export const VERIFY_FIRST = 'Verify this machine first.';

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
