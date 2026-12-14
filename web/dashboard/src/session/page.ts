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

// The first refusal of this session as another user's (user_mismatch, socket close 4003) ends this
// sign-in:
// nothing is tried again.

import type { HttpApi } from '@/api/client';
import { SignalingSocket } from '@/api/signaling';
import type { DashboardConfig } from '@/lib/config';
import { Workspaces } from '@/runtime/workspace';
import { V2 } from '@/runtime/workspace-format';
import { WorkspaceSync, type SyncHandle } from '@/runtime/workspace-sync';

export class PageSignIn {
  readonly userId: string;
  readonly api: HttpApi;
  readonly signaling: SignalingSocket;
  readonly workspace: Workspaces;
  readonly sync: SyncHandle;
  private over = false;

  constructor(
    cfg: DashboardConfig,
    meApi: HttpApi,
    userId: string,
    onForeign: () => void,
    store?: Storage | null,
  ) {
    const foreign = () => this.end(onForeign);
    this.userId = userId;
    this.api = meApi.forUser(userId, foreign);
    this.signaling = new SignalingSocket(cfg.cpOrigin, userId, foreign);
    this.workspace = new Workspaces(cfg, this.api, this.signaling, userId, store);
    const sync = new WorkspaceSync(this.workspace.asLayout(), this.api, userId, {
      onForeign: foreign,
      format: V2,
    });
    this.workspace.setHold((on) => sync.hold(on));
    this.sync = sync;
  }

  get ended(): boolean {
    return this.over;
  }

  end(then?: () => void): void {
    if (this.over) return;
    this.over = true;
    this.api.close();
    this.sync.stop();
    this.workspace.closeAll();
    this.signaling.close();
    then?.();
  }
}

export function pageTeardown(current: () => PageSignIn | null, also?: () => void): () => void {
  return () => {
    current()?.end();
    also?.();
  };
}
