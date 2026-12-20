// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useCallback } from 'react';
import type { Api } from '@/api/client';
import type { Labels } from '@/api/labels';
import { awaitInventory, listenerApproval, runOperation, type ListenerApproval } from '@/api/operations';
import type { Signaling } from '@/api/signaling';
import type { InventoryItem, OpError, OperationDoc, ResourceListResponse } from '@/api/types';
import { WireError } from '@/api/wire';
import { useLem } from '@/app-context';
import { useInventory } from '@/lib/inventory';

export type CreateOutcome =
  | { kind: 'created'; item: InventoryItem }
  | { kind: 'approval'; listener: ListenerApproval }
  | { kind: 'error'; message: string; code?: OpError['code'] };

export interface CreateDeps {
  api: Api;
  signaling: Signaling;
  // Without it a label goes plain, as to an engine older than labels.
  labels?: Pick<Labels, 'seal'>;
  signal?: AbortSignal;
  reloadMachine: (machineId: string) => Promise<ResourceListResponse | null>;
}

const noun = (doc: OperationDoc): string => (doc.kind === 'app.create' ? 'The app' : 'The terminal');

export async function createResource(
  deps: CreateDeps,
  machineId: string,
  doc: OperationDoc,
): Promise<CreateOutcome> {
  const { api, signaling, labels, signal, reloadMachine } = deps;
  try {
    const sent = labels === undefined ? doc : await labels.seal(machineId, doc);
    const out = await runOperation(api, signaling, machineId, sent, undefined, { signal });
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

export function useCreateResource(): (machineId: string, doc: OperationDoc) => Promise<CreateOutcome> {
  const { api, signaling, labels, workspace } = useLem();
  const { reloadMachine } = useInventory();
  return useCallback(
    (machineId: string, doc: OperationDoc) =>
      createResource({ api, signaling, labels, signal: workspace.signal, reloadMachine }, machineId, doc),
    [api, signaling, labels, workspace, reloadMachine],
  );
}
