// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A sign-in in a browser the person does not trust leaves nothing of Lock behind it, however it ended.

import { forgetNote } from '@/lock/news';
import { forgetPasses, forgetLock, IdbLockStore, type LockStore } from '@/lock/store';
import { cleared, leftOver } from '@/lock/trust';
import { forgetAccounts } from '@/machine/names-store';

// session: the one the browser is in now; null for none. What fails is tried again at the next visit.
export async function clearUntrusted(
  session: string | null,
  store: LockStore = new IdbLockStore(),
): Promise<void> {
  const accounts = leftOver(session);
  if (accounts.length === 0) return;
  await forgetPasses(store).catch(() => {});
  const names = await forgetAccounts();
  for (const account of accounts)
    try {
      if (await forgetLock(account, store)) forgetNote(account);
      if (names) cleared(account);
    } catch {
      // It stays noted.
    }
}
