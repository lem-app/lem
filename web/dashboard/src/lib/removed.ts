// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The machines that a person removed in this browser. The control plane may go on listing one, and nothing here
// gives it anything again.

const key = (account: string): string => `lem.removed.v1:${account}`;

export function removedHere(account: string): ReadonlySet<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key(account)) ?? '[]');
    return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

export function noteRemoved(account: string, machineId: string): void {
  try {
    localStorage.setItem(key(account), JSON.stringify([...new Set([...removedHere(account), machineId])]));
  } catch {
    // Not kept: the control plane's word on it is what is left.
  }
}
