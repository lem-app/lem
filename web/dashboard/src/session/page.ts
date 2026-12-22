// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The first refusal of this session as another user's (user_mismatch, socket close 4003) ends this
// sign-in:
// nothing is tried again.

import type { HttpApi } from '@/api/client';
import { SignalingSocket } from '@/api/signaling';
import type { DashboardConfig } from '@/lib/config';
import { AccountStore } from '@/machine/names-store';
import { Workspaces } from '@/runtime/workspace';
import { V2 } from '@/runtime/workspace-format';
import { WorkspaceSync, type SyncHandle } from '@/runtime/workspace-sync';

export class PageSignIn {
  readonly userId: string;
  readonly api: HttpApi;
  readonly signaling: SignalingSocket;
  readonly accounts: AccountStore;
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
    const foreign = () => {
      // The other user's page empties the rest: only this one's own is this page's to remove.
      void this.accounts.forget();
      this.end(onForeign);
    };
    this.accounts = new AccountStore({ cpOrigin: cfg.cpOrigin, id: userId });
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
    this.accounts.end();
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
