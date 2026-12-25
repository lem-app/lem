// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What of the trust question still waits in this tab: the question after a sign-in, a Not now to be heard,
// and the way back from a step-up.

const KEYS = {
  ask: 'lem.trust-ask.v1',
  no: 'lem.trust-no.v1',
  trip: 'lem.step-up.v1',
};
type Waiting = keyof typeof KEYS;

/** False: the tab keeps nothing. */
export function keep(tab: Storage | null, what: Waiting, text: string): boolean {
  try {
    tab?.setItem(KEYS[what], text);
    return tab !== null;
  } catch {
    return false;
  }
}

export function read(tab: Storage | null, what: Waiting): string | null {
  try {
    return tab?.getItem(KEYS[what]) ?? null;
  } catch {
    return null;
  }
}

export function forget(tab: Storage | null, what: Waiting): void {
  try {
    tab?.removeItem(KEYS[what]);
  } catch {
    // Nothing kept.
  }
}

export function take(tab: Storage | null, what: Waiting): string | null {
  const text = read(tab, what);
  forget(tab, what);
  return text;
}
