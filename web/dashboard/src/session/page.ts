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
 * A page's sign-in: what the page builds for the user GET /v1/me named when
 * it loaded, and ends as one (ADR-0003 implementation notes §H).
 *
 * The session cookie is the browser's, shared by every tab; the page is
 * built for one user. Its API names that user on every request (Lem-User)
 * and its signaling socket on every upgrade (?user=), so a session that
 * became someone else's (signed in in another tab) is refused, and the
 * first refusal, from any request (user_mismatch) or the socket (4003),
 * ends this sign-in: the workspace sync, the frames and the signaling
 * socket stop, nothing is tried again, and the page says so (onForeign).
 */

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

  /** meApi: the unbound API the page read GET /v1/me with. onForeign: the
   * session is another user's; it runs once, after this sign-in ended.
   * panes: the deployment keeps the workspace as version 2 (me.response
   * panes, ADR-0015 step 2). */
  constructor(
    cfg: DashboardConfig,
    meApi: HttpApi,
    userId: string,
    onForeign: () => void,
    store?: Storage | null,
    opts: { panes?: boolean } = {},
  ) {
    const foreign = () => this.end(onForeign);
    this.userId = userId;
    this.api = meApi.forUser(userId, foreign);
    this.signaling = new SignalingSocket(cfg.cpOrigin, userId, foreign);
    this.workspace = new Workspaces(cfg, this.api, this.signaling, userId, store, opts);
    const sync =
      opts.panes === true
        ? new WorkspaceSync(this.workspace.asLayout(), this.api, userId, { onForeign: foreign, format: V2 })
        : new WorkspaceSync(this.workspace, this.api, userId, { onForeign: foreign });
    // A press or a drag here holds another device's document back until it
    // ends (ADR-0015 §4.6): Workspaces.hold.
    this.workspace.setHold((on) => sync.hold(on));
    this.sync = sync;
  }

  get ended(): boolean {
    return this.over;
  }

  /** Ends this sign-in here, once: the workspace sync, every frame and the
   * signaling socket (its heartbeat with it). then runs on the first call
   * only. */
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

/** The sign-out's local teardown (SignOutDeps.teardownLocal), for this
 * tab's own sign-out and a resumed one alike: the page's sign-in, if it
 * has one, ends as every other way it ends (PageSignIn.end); then also. */
export function pageTeardown(current: () => PageSignIn | null, also?: () => void): () => void {
  return () => {
    current()?.end();
    also?.();
  };
}
