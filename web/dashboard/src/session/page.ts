// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The first refusal of this session as another user's (user_mismatch, socket close 4003) ends this
// sign-in:
// nothing is tried again.

import type { HttpApi } from '@/api/client';
import { SignalingSocket } from '@/api/signaling';
import { Device } from '@/device/device';
import { IdbDeviceStore } from '@/device/store';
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
    device: Device = new Device(userId, new IdbDeviceStore(), { suffix: cfg.originSuffix }),
  ) {
    const foreign = () => this.end(onForeign);
    this.userId = userId;
    this.api = meApi.forUser(userId, foreign);
    this.signaling = new SignalingSocket(cfg.cpOrigin, userId, foreign);
    this.workspace = new Workspaces(cfg, this.api, this.signaling, userId, store, { device });
    // Made at sign-in, not at the first connection: a second tab signing in at once waits for it.
    // Then the roster is compared with the account's: a removal or a new browser shows at load.
    device.useSlot(this.api);
    // A removal is sent to each machine over this socket, and each machine's signed head comes back
    // on it; the device takes only what verifies under the key it pinned.
    const signaling = this.signaling;
    device.useCourier({
      deliver: (machineId) => signaling.send({ type: 'roster.deliver', machine_id: machineId }),
    });
    signaling.onRosterAck((m) => void device.takeAck(m).catch(() => {}));
    void device
      .identity()
      .then(() => device.sync())
      .catch(() => {});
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
