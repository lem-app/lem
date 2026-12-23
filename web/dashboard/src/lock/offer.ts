// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { MOST, type Offer } from './keeper';
import type { Passkey } from './statements';

export interface Place {
  // The person trusts this browser.
  trusted: boolean;
  // This browser has a pass that is still good.
  open: boolean;
  // A machine has just said that there is no newer history.
  checked: boolean;
  pending: boolean;
  passkeys: readonly Pick<Passkey, 'syncable'>[];
  // What opened this lock on this page, and where the browser says it is.
  by: { attachment: string | null; syncable: boolean } | null;
  // Whether this device could have a passkey of its own.
  makesHere: boolean;
  answered: (o: Offer) => boolean;
}

/** Whether a passkey may be offered in this browser, and which: every condition is here. A security key is
 * another device too, and its passkeys cannot sync. */
export function mayOffer({
  trusted,
  open,
  checked,
  pending,
  passkeys,
  by,
  makesHere,
  answered,
}: Place): Offer | null {
  if (!trusted || !open || pending) return null;
  const elsewhere = by?.attachment === 'cross-platform' && by.syncable;
  if (elsewhere && makesHere && passkeys.length < MOST && !answered('here')) return 'here';
  const alone = checked && passkeys.length === 1 && passkeys[0]?.syncable === false;
  return alone && !answered('second') ? 'second' : null;
}
