// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The last screens of the user's own terminals, for a page loaded again: each is sealed and opened by the
// terminal's frame, with a key for that one terminal, and kept beside the account's keys. Half of what the
// key is made from rests here; the control plane gives the other for as long as the sign-in lives, so that
// what a disk still holds after that opens for nobody. One gate says whether a screen may be kept and
// whether it may be shown, and what it no longer lets goes.

import { decodeBase64Url, encodeBase64Url, encodeDomain, encodeStr16 } from '@lem/runtime/lem-protocol.js';
import type { SavedScreen } from '@/api/types';
import { mayAsk, type Lock, type LockView } from '@/lock/keeper';
import { trustNow, type Trusting } from '@/lock/trust';
import { concat } from '@/machine/codec';
import type { Account } from '@/machine/names';
import type { AccountStore, KeptScreen, ScreenPlace } from '@/machine/names-store';
import { keepsScreens, watchKeepsScreens } from './screens-pref';
import type { InventoryState } from './workspace';

// As saved-screen.js's SCREEN.hold.
export const SCREEN_HOLD_MS = 3_600_000;
export const SCREENS_MAX = 8;

export interface FrameScreen {
  key: string;
  saved?: SavedScreen;
}

// What one terminal's connection is given of it.
export interface TerminalScreen {
  open(): Promise<FrameScreen | null>;
  // Asked again as the frame is told.
  lets(): boolean;
  // Told as that may have changed.
  watch(fn: () => void): () => void;
  keep(at: number, sealed: string | undefined): void;
}

interface Deps {
  account: Account;
  store: Pick<AccountStore, 'screen' | 'keepScreens' | 'dropScreen'>;
  trust: Trusting;
  lock: Pick<Lock, 'view' | 'subscribe'>;
  // The control plane's half (MeResponse.screen_half). Without it nothing is kept.
  half: string | undefined;
}

// Null while what this browser knows of Lock is still being read.
export function lockLets(v: LockView, machineId: string, now = Date.now()): boolean | null {
  if (v.kept === 'loading') return null;
  const m = v.machines.get(machineId);
  if (m?.on === true) return v.state === 'open' && !m.other && v.until !== null && v.until * 1000 > now;
  return !v.account && mayAsk(v, machineId);
}

function isGone(inv: InventoryState | null, [machineId, terminalId]: ScreenPlace): boolean {
  if (inv?.machines.state !== 'ok') return false;
  if (inv.machines.value.find((m) => m.machine_id === machineId)?.status !== 'active') return true;
  const list = inv.resources[machineId];
  return list?.state === 'ok' && !list.value.resources.some((r) => r.ref.id === terminalId);
}

const isFresh = (at: number, now = Date.now()): boolean => at <= now && now - at < SCREEN_HOLD_MS;

const newHalf = (): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), 'HKDF', false, ['deriveBits']);

export class SavedScreens {
  private readonly d: Deps;
  private readonly halves = new Map<string, CryptoKey>();
  private readonly unwatch: (() => void)[];
  private readonly told = new Set<() => void>();
  private inv: InventoryState | null = null;
  private swept = '';
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(d: Deps) {
    this.d = d;
    const look = () => this.look();
    // A timer stands still while a computer sleeps.
    const seen = () => {
      if (document.visibilityState === 'visible') void this.sweep();
    };
    document.addEventListener('visibilitychange', seen);
    this.unwatch = [
      d.trust.watch(look),
      d.lock.subscribe(look),
      watchKeepsScreens(look),
      () => document.removeEventListener('visibilitychange', seen),
    ];
    void this.sweep();
  }

  of(machineId: string, terminalId: string): TerminalScreen {
    const at: ScreenPlace = [machineId, terminalId];
    return {
      open: () => this.open(at),
      lets: () => this.lets(machineId) === true,
      watch: (fn) => {
        this.told.add(fn);
        return () => this.told.delete(fn);
      },
      keep: (when, sealed) => void this.keep(at, when, sealed),
    };
  }

  listed(inv: InventoryState): void {
    this.inv = inv;
    this.look();
  }

  close(): void {
    this.closed = true;
    for (const fn of this.unwatch) fn();
    if (this.timer !== null) clearTimeout(this.timer);
  }

  private get session(): string {
    return this.d.trust.now().session;
  }

  private get keeps(): boolean {
    const { account, half, trust } = this.d;
    return half !== undefined && keepsScreens() && trustNow(account.id, trust.now()).is === 'trusted';
  }

  private lets(machineId: string): boolean | null {
    return this.keeps && lockLets(this.d.lock.view, machineId);
  }

  private readonly stays = (at: ScreenPlace, s: KeptScreen): boolean =>
    s.session === this.session && isFresh(s.at) && !isGone(this.inv, at) && this.lets(at[0]) !== false;

  // The gate's own words: a sweep is due as they change, not each time someone says something.
  private look(): void {
    const { view } = this.d.lock;
    const machines = this.inv?.machines.state === 'ok' ? this.inv.machines.value : [];
    const said = JSON.stringify([
      this.keeps,
      view.kept,
      view.state,
      view.account,
      [...view.machines.keys()].map((id) => [id, this.lets(id)]),
      machines.map((m) => {
        const list = this.inv?.resources[m.machine_id];
        return [m.machine_id, m.status, list?.state === 'ok' && list.value.resources.map((r) => r.ref.id)];
      }),
    ]);
    if (said === this.swept) return;
    this.swept = said;
    void this.sweep();
    for (const fn of [...this.told]) fn();
  }

  private async sweep(fresh?: { at: ScreenPlace; screen: KeptScreen }): Promise<void> {
    const oldest = await this.d.store.keepScreens(this.stays, SCREENS_MAX, fresh);
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (oldest === null || this.closed) return;
    this.timer = setTimeout(() => void this.sweep(), oldest + SCREEN_HOLD_MS - Date.now());
  }

  private async lockRead(): Promise<void> {
    const { lock } = this.d;
    if (lock.view.kept !== 'loading') return;
    await new Promise<void>((resolve) => {
      const off = lock.subscribe(() => {
        if (lock.view.kept === 'loading') return;
        off();
        resolve();
      });
    });
  }

  private async open(at: ScreenPlace): Promise<FrameScreen | null> {
    await this.lockRead();
    if (this.d.half === undefined || this.lets(at[0]) !== true) return null;
    const kept = await this.d.store.screen(at);
    const saved = kept !== null && this.stays(at, kept) ? kept : null;
    const half = saved?.half ?? this.halves.get(at.join(' ')) ?? (await newHalf());
    this.halves.set(at.join(' '), half);
    const key = await this.keyFor(half, at, decodeBase64Url(this.d.half));
    return saved === null ? { key } : { key, saved: { at: saved.at, sealed: saved.sealed } };
  }

  private async keyFor(half: CryptoKey, at: ScreenPlace, salt: Uint8Array): Promise<string> {
    const { cpOrigin, id } = this.d.account;
    const info = concat([
      encodeDomain('lem-screen-v1'),
      ...[cpOrigin, id, this.session, ...at].map((s) => encodeStr16(s)),
    ]);
    const how = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(salt), info: new Uint8Array(info) };
    return encodeBase64Url(new Uint8Array(await crypto.subtle.deriveBits(how, half, 256)));
  }

  private async keep(at: ScreenPlace, when: number, sealed: string | undefined): Promise<void> {
    const half = this.halves.get(at.join(' '));
    if (half === undefined) return;
    if (sealed === undefined) return this.d.store.dropScreen(at);
    if (this.lets(at[0]) !== true) return;
    await this.sweep({ at, screen: { session: this.session, at: when, sealed, half } });
  }
}
