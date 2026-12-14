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

/** The connection the workspace tests fake (vi.mock in place of
 * runtime/connection): it mounts its frame where it is started, and its
 * state is set by the test. `made` lists the resource of each one made. It
 * imports nothing of the app: the mock's factory loads it while the app's
 * modules are still loading. */

import { vi } from 'vitest';
import type { CreateOutcome } from '@/components/dialogs/create';
import type { ConnSnapshot } from '@/runtime/connection';

export const made: string[] = [];
export class FakeConn {
  snapshot: ConnSnapshot = {
    status: 'open',
    path: 'direct',
    transport: 'auto',
    reconnectsLeft: 3,
    detail: '',
  };
  private readonly fns = new Set<() => void>();
  private readonly host: {
    el: HTMLElement;
    post?: (m: { v: 1; t: 'init' } & Record<string, unknown>) => void;
    reload?: () => void;
  };
  constructor(d: {
    host: {
      el: HTMLElement;
      post?: (m: { v: 1; t: 'init' } & Record<string, unknown>) => void;
      reload?: () => void;
    };
    resource: { ref: { id: string } };
  }) {
    this.host = d.host;
    made.push(d.resource.ref.id);
  }
  subscribe(fn: () => void) {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  }
  set(p: Partial<ConnSnapshot>) {
    this.snapshot = { ...this.snapshot, ...p };
    for (const fn of this.fns) fn();
  }
  start = vi.fn(async (parent: HTMLElement) => {
    parent.appendChild(this.host.el);
    // The frame's init, as the connection sends it once the frame is up: a
    // give waits for it (FrameHost.focus).
    this.host.post?.({
      v: 1,
      t: 'init',
      kind: 'terminal',
      user_id: 'u_1',
      machine_id: 'm',
      resource_id: 'r',
    });
  });
  close = vi.fn();
  reconnect = vi.fn(async () => {});
  // The "Still loading" Reload (ResourceConnection.reloadFrame): the frame
  // in a new element (FrameHost.reload), and its init once up.
  reloadFrame = vi.fn(async () => {
    this.host.reload?.();
    this.host.post?.({ v: 1, t: 'init', kind: 'app', user_id: 'u_1', machine_id: 'm', resource_id: 'r' });
  });
}
// terminal.create, as the dialogs' create path runs it.
export const create =
  vi.fn<(machineId: string, doc: { kind: string; args: unknown }) => Promise<CreateOutcome>>();
