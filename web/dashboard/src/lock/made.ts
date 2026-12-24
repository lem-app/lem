// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The passkeys made in this browser that no history kept here has shown yet. A page can end between
// making one and its being signed for, and a later page then has to know of it. A note says that one was
// made, for which lock and which machines there were to sign for, never that nothing was signed for it: a
// computer that loses power can lose the last thing written. Each has an entry of its own, so that no page
// writes over another's.

const KEY = 'lem.lock-made.v1:';

const of = (account: string): string => `${KEY}${account} `;

export interface MadeFor {
  lockId: string;
  // The machines that a statement with it in may have gone to.
  machines: readonly string[];
}

export function madeFor(account: string, id: string): MadeFor | null {
  const [lockId, ...machines] = localStorage.getItem(of(account) + id)?.split(' ') ?? [];
  return lockId === undefined ? null : { lockId, machines };
}

export function noteMade(account: string, id: string, { lockId, machines }: MadeFor): void {
  try {
    localStorage.setItem(of(account) + id, [lockId, ...machines].join(' '));
  } catch {
    // The storage is full. No later page tells the password manager of it.
  }
}

export const dropMade = (account: string, id: string): void => localStorage.removeItem(of(account) + id);

export function allMade(account: string): string[] {
  try {
    const key = of(account);
    return Object.keys(localStorage)
      .filter((k) => k.startsWith(key))
      .map((k) => k.slice(key.length));
  } catch {
    return [];
  }
}

const name = (account: string): string => `lem-lock-made ${account}`;

// For as long as a page has a passkey on its way into the lock. Resolves once it holds, with what lets go
// and resolves once it has; a page that ends lets go by itself.
export function holdMade(account: string): Promise<() => Promise<void>> {
  if (!('locks' in navigator)) return Promise.resolve(() => Promise.resolve());
  return new Promise((held, failed) => {
    let letGo = () => {};
    const run = () => {
      held(() => (letGo(), over));
      return new Promise<void>((done) => (letGo = done));
    };
    const over = navigator.locks.request(name(account), { mode: 'shared' }, run).catch(failed);
  });
}

// Only while no page has one on its way, and never where the browser cannot tell.
export async function whenNoneHeld(account: string, run: () => Promise<void>): Promise<void> {
  if (!('locks' in navigator)) return;
  await navigator.locks.request(name(account), { ifAvailable: true }, async (lock) => {
    if (lock !== null) await run();
  });
}
