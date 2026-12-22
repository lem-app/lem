// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { LockReport } from '@/api/types';
import type { MachineShare } from './keeper';

// A machine's report comes in parts where it is long. The first names the lock, any of them may say that
// what was handed over was refused, and all else is as the latest says. The Changes are joined elsewhere.
export function joined(whole: LockReport | null, part: LockReport): LockReport {
  if (whole === null) return part;
  const { first, genesis, refused } = whole;
  return {
    ...part,
    ...(first === undefined ? {} : { first }),
    ...(genesis === undefined ? {} : { genesis }),
    ...(refused === undefined ? {} : { refused }),
  };
}

// The shares a machine told of. Null is not "none": the report is not whole, or the machine could not
// read them.
export function sharesIn(r: LockReport | undefined): { shares: MachineShare[] | null; sharesCut: boolean } {
  if (r?.shares === undefined || r.more === true) return { shares: null, sharesCut: false };
  const shares = r.shares.map(({ id, resource, grantee, role, not_after, held, ended }) => ({
    id,
    resource,
    grantee,
    role,
    notAfter: not_after,
    held: held !== undefined,
    ended: ended === true,
  }));
  return { shares, sharesCut: r.shares_cut === true };
}
