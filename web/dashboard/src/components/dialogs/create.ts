// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

/**
 * Creating a terminal or connecting an app (operations terminal.create and
 * app.create), for the dialogs that do it: the operation runs to its final
 * result, then the machine's list is read until it shows the new resource
 * (awaitInventory: the engine reports it a moment after the result), and the
 * shared inventory is refreshed with it.
 *
 * A port served by another user's program is not an error but a question
 * (ADR-0004 §4.2): the answer is 'approval', and the owner's yes is a new
 * app.create document, with a new key and listener_uid set.
 */

import { useCallback } from 'react';
import type { Api } from '@/api/client';
import { awaitInventory, listenerApproval, runOperation, type ListenerApproval } from '@/api/operations';
import type { Signaling } from '@/api/signaling';
import type { InventoryItem, OpError, OperationDoc, ResourceListResponse } from '@/api/types';
import { WireError } from '@/api/wire';
import { useLem } from '@/app-context';
import { useInventory } from '@/lib/inventory';

export type CreateOutcome =
  | { kind: 'created'; item: InventoryItem }
  | { kind: 'approval'; listener: ListenerApproval }
  /** code: the engine's, when it refused the operation (name_taken, say). */
  | { kind: 'error'; message: string; code?: OpError['code'] };

export interface CreateDeps {
  api: Api;
  signaling: Signaling;
  /** The sign-in's end (Workspace.signal): nothing is sent after it. */
  signal?: AbortSignal;
  /** Refreshes the shared inventory's list of that machine and gives it. */
  reloadMachine: (machineId: string) => Promise<ResourceListResponse | null>;
}

const noun = (doc: OperationDoc): string => (doc.kind === 'app.create' ? 'The app' : 'The terminal');

/** Runs a terminal.create or app.create and finds what it made. */
export async function createResource(
  deps: CreateDeps,
  machineId: string,
  doc: OperationDoc,
): Promise<CreateOutcome> {
  const { api, signaling, signal, reloadMachine } = deps;
  try {
    const out = await runOperation(api, signaling, machineId, doc, undefined, { signal });
    if (!out.ok) {
      const listener = doc.kind === 'app.create' ? listenerApproval(out.error) : null;
      if (listener !== null) return { kind: 'approval', listener };
      return { kind: 'error', message: out.error.message, code: out.error.code };
    }
    const fresh = await awaitInventory(api, machineId, doc, out.target);
    const list = await reloadMachine(machineId);
    const id = out.target?.id;
    const item = id === undefined ? undefined : list?.resources.find((r) => r.ref.id === id);
    if (!fresh || item === undefined)
      return {
        kind: 'error',
        message: `${noun(doc)} was made, but the machine has not listed it yet. It shows on the machine's page once it does.`,
      };
    if ('state' in item && item.state !== 'running')
      return { kind: 'error', message: `The terminal did not start: it is ${item.state}.` };
    return { kind: 'created', item };
  } catch (e) {
    return {
      kind: 'error',
      message:
        e instanceof WireError ? 'That value is not allowed.' : e instanceof Error ? e.message : 'Failed.',
    };
  }
}

/** createResource with this sign-in's API, socket and inventory. */
export function useCreateResource(): (machineId: string, doc: OperationDoc) => Promise<CreateOutcome> {
  const { api, signaling, workspace } = useLem();
  const { reloadMachine } = useInventory();
  return useCallback(
    (machineId: string, doc: OperationDoc) =>
      createResource({ api, signaling, signal: workspace.signal, reloadMachine }, machineId, doc),
    [api, signaling, workspace, reloadMachine],
  );
}
