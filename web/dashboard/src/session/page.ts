// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The first refusal of this session as another user's (user_mismatch, socket close 4003) ends this
// sign-in:
// nothing is tried again.

import type { HttpApi } from '@/api/client';
import { SignalingSocket } from '@/api/signaling';
import type { MeResponse } from '@/api/types';
import { oldPasskeyName } from '@/components/lock/passkey-name';
import type { DashboardConfig } from '@/lib/config';
import { AccountStore } from '@/machine/names-store';
import { Names } from '@/machine/open-names';
import { machineSecret, runOperation, type HeldSecret } from '@/api/operations';
import { LockKeeper } from '@/lock/core';
import { makesHere, mayAsk, signalGone, signalName } from '@/lock/keeper';
import { IdbLockStore } from '@/lock/store';
import { Workspaces } from '@/runtime/workspace';
import { SavedScreens } from '@/runtime/saved-screens';
import { V2 } from '@/runtime/workspace-format';
import { WorkspaceSync, type SyncHandle } from '@/runtime/workspace-sync';
import { ToldTrust } from './told';

export class PageSignIn {
  readonly userId: string;
  readonly api: HttpApi;
  readonly signaling: SignalingSocket;
  readonly accounts: AccountStore;
  readonly workspace: Workspaces;
  readonly sync: SyncHandle;
  readonly lock: LockKeeper;
  readonly names: Names;
  readonly told: ToldTrust;
  private readonly screens: SavedScreens;
  private over = false;

  constructor(
    cfg: DashboardConfig,
    meApi: HttpApi,
    userId: string,
    onForeign: () => void,
    store?: Storage | null,
    lockOffered = false,
    user?: MeResponse['user'],
    told = new ToldTrust({}, Date.now()),
    screenHalf?: string,
  ) {
    const foreign = () => {
      // The other user's page empties the rest: only this one's own is this page's to remove.
      void this.accounts.forget();
      this.end(onForeign);
    };
    this.accounts = new AccountStore({ cpOrigin: cfg.cpOrigin, id: userId }, () => !this.lock.holdsUntrusted);
    this.userId = userId;
    this.told = told;
    this.api = meApi.forUser(userId, foreign, () => told.now().is === 'short');
    this.signaling = new SignalingSocket(cfg.cpOrigin, userId, foreign);
    const rpId = new URL(cfg.cpOrigin).hostname;
    this.lock = new LockKeeper({
      api: this.api,
      signaling: this.signaling,
      cpOrigin: cfg.cpOrigin,
      accountId: userId,
      rpId,
      offered: lockOffered,
      store: new IdbLockStore(),
      trust: told,
      untrusted: (machineId) => {
        const gone = this.dropSecret(machineId);
        this.names.hide(machineId);
        return gone;
      },
      run: (machineId, doc) => runOperation(this.api, this.signaling, this.workspace, machineId, doc),
      names: this.accounts,
      secret: (machineId) => this.secret(machineId),
      gone: signalGone(rpId),
      old: (lockId, at) => {
        if (user !== undefined) signalName(rpId)(lockId, oldPasskeyName(user, at));
      },
      makesHere,
      renewed: (machineId) => void this.dropSecret(machineId),
    });
    this.screens = new SavedScreens({
      account: { cpOrigin: cfg.cpOrigin, id: userId },
      store: this.accounts,
      trust: told,
      lock: this.lock,
      half: screenHalf,
    });
    this.workspace = new Workspaces(cfg, this.api, this.signaling, userId, store, {
      lock: this.lock,
      screens: this.screens,
    });
    this.names = new Names({
      account: { cpOrigin: cfg.cpOrigin, id: userId },
      store: this.accounts,
      secrets: this.workspace.secrets,
      ask: (machineId) =>
        machineSecret(this.api, this.signaling, this.workspace, machineId, { signal: this.workspace.signal }),
      idle: () => this.workspace.actions.idle(),
      alone: (machineId, run) =>
        navigator.locks === undefined
          ? run()
          : navigator.locks.request(`lem-names ${userId} ${machineId}`, run),
      mayAsk: (machineId) => mayAsk(this.lock.view, machineId),
    });
    this.api.names = this.names;
    this.lock.subscribe(() => this.names.retry());
    const sync = new WorkspaceSync(this.workspace.asLayout(), this.api, userId, {
      onForeign: foreign,
      format: V2,
    });
    this.workspace.setHold((on) => sync.hold(on));
    this.sync = sync;
  }

  // The machine's secret, and all that this browser made from it.
  private dropSecret(machineId: string): Promise<boolean> {
    this.workspace.secrets.drop(machineId);
    return this.names.drop(machineId);
  }

  private async secret(machineId: string): Promise<HeldSecret> {
    const { secrets, signal } = this.workspace;
    const held = secrets.get(machineId) ?? secrets.coming(machineId);
    if (held !== null) return held;
    const answer = secrets.ask(machineId, () =>
      machineSecret(this.api, this.signaling, this.workspace, machineId, { signal }),
    );
    secrets.expect(machineId, answer);
    return answer;
  }

  get ended(): boolean {
    return this.over;
  }

  end(then?: () => void): void {
    if (this.over) return;
    this.over = true;
    this.accounts.end();
    this.screens.close();
    this.lock.close();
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
