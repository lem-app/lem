// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { MeResponse } from '@/api/types';
import { ADD_PATH } from '@/lib/add-link';
import { LINK_MS, type Line } from '@/machine/link';
import { stepUpFrom, type Trip } from './step-up';

// The step-up this load ends, if it was for a press on Add: back from it, or given up on the way.
export interface AddTrip {
  trip: Trip;
  back: boolean;
}

export interface AfterAdd {
  press: 'goes-on' | 'gave-up';
  name: string;
  // The machine whose removal is asked for again.
  remove: string | null;
}

export type AfterLine = AfterAdd & { line: Line };

export function pressAdd(
  tab: Storage | null,
  session: Pick<MeResponse, 'session_id'>,
  rid: string,
  name: string,
  remove?: string,
): boolean {
  if (session.session_id === undefined) return false;
  return stepUpFrom(tab, ADD_PATH, { add: { session: session.session_id, rid, name, remove } });
}

// The same from the dialog, whose line only the page knows: it goes with the press, and the next load of
// the tab takes both.
export function pressOnLine(
  tab: Storage | null,
  session: Pick<MeResponse, 'session_id'>,
  path: string,
  line: Line,
  name: string,
  remove: string,
): boolean {
  if (session.session_id === undefined) return false;
  const [rid, secret] = [encodeBase64Url(line.rid), encodeBase64Url(line.secret)];
  return stepUpFrom(tab, path, { add: { session: session.session_id, rid, name, remove, secret } });
}

// What becomes of the press on the link that is open now. Null: there was none.
export function afterAdd(
  ended: AddTrip | null,
  session: Pick<MeResponse, 'session_id' | 'step_up_fresh'>,
  rid: string,
): AfterAdd | null {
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
  const press = back && session.step_up_fresh ? 'goes-on' : 'gave-up';
  return { press, name: trip.add.name, remove: press === 'goes-on' ? (trip.add.remove ?? null) : null };
}

// The same for the dialog, with its line.
export function afterLine(
  ended: AddTrip | null,
  session: Pick<MeResponse, 'session_id' | 'step_up_fresh'>,
): AfterLine | null {
  const add = ended?.trip.add;
  if (add?.secret === undefined) return null;
  const after = afterAdd(ended, session, add.rid);
  if (after === null) return null;
  return { ...after, line: { rid: decodeBase64Url(add.rid), secret: decodeBase64Url(add.secret) } };
}
