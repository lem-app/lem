// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { MeResponse } from '@/api/types';
import { ADD_PATH } from '@/lib/add-link';
import { LINK_MS } from '@/machine/link';
import { stepUpFrom, type Trip } from './step-up';

// The step-up this load ends, if it was for a press on Add: back from it, or given up on the way.
export interface AddTrip {
  trip: Trip;
  back: boolean;
}

export function pressAdd(
  tab: Storage | null,
  session: Pick<MeResponse, 'session_id'>,
  rid: string,
  name: string,
): boolean {
  if (session.session_id === undefined) return false;
  return stepUpFrom(tab, ADD_PATH, { add: { session: session.session_id, rid, name } });
}

// What becomes of the press on the link that is open now. Null: there was none.
export function afterAdd(
  ended: AddTrip | null,
  session: Pick<MeResponse, 'session_id' | 'step_up_fresh'>,
  rid: string,
): { press: 'goes-on' | 'gave-up'; name: string } | null {
  if (ended === null) return null;
  const { trip, back } = ended;
  const age = Date.now() - trip.at;
  if (
    trip.add === undefined ||
    trip.add.session !== session.session_id ||
    trip.add.rid !== rid ||
    age < 0 ||
    age >= LINK_MS
  )
    return null;
  return { press: back && session.step_up_fresh ? 'goes-on' : 'gave-up', name: trip.add.name };
}
