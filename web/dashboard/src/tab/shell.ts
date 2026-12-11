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
 * The tab shell's controller (ADR-0014): from what the page was loaded at
 * to the one frame it holds, and its end. No React here; TabApp draws
 * `screen` and calls back.
 *
 *   load       a clear owed from an earlier end runs first, before any
 *              open or frame (§8)
 *   start      a new open (§4.2 steps 1-3): bounce to the dashboard
 *   land       the exchange (steps 6-7)
 *   / or deep  with a current key: a read token, then the tab session's
 *              resource; without one, or when the key was superseded, a
 *              new open that keeps the path
 *   live       me read; the frame's origin computed from it and held to
 *              this host's core; an app's path waits for the interstitial
 *              (§6); then the connection on the tab API and the tab's own
 *              signaling socket (§5.2)
 *   end        §8: signed_out and share_ended clear (marked first), and
 *              unknown; expired, gone, replaced never; rekeyed opens again.
 *              A clear needs the kind (an app's partition; a terminal holds
 *              nothing): unknown, no frame was ever loaded here, so nothing
 *              is cleared or marked
 *   off        a not_found that is not the token route's unknown_key (own
 *              tabs switched off answers it to every route) ends nothing:
 *              "not available right now", asked again by itself
 *
 * The frame is posted init and the connection messages only (the driver's,
 * runtime/connection.ts): never the token, a key, a signature, a nonce, a
 * code or an open's secret.
 */

import { ProblemError } from '@/api/client';
import { SignalingSocket } from '@/api/signaling';
import type { InventoryItem, PresenceResponse, TabMeResponse, TabShare } from '@/api/types';
import { SCHEMA } from '@/api/wire';
import { PresenceStore } from '@/lib/presence-store';
import { plain } from '@/lib/sharing';
import { ResourceConnection } from '@/runtime/connection';
import { FrameHost } from '@/runtime/frame-host';
import { ProgramCopy } from '@/runtime/program-copy';
import { ReconnectLimiter } from '@/runtime/reconnect';
import { clearOriginInFrame } from '@/session/signout';
import { labelOrigin, originCore, prefixFor } from '@lem/runtime/lem-label.js';
import { validate, WireError } from '@lem/runtime/lem-wire.js';
import type { Landing } from './address';
import { TabLimited, type TabApiLike } from './api';
import { clearApp, clearOwed, clearPaid, endClears } from './clear';
import type { TabConfig } from './config';
import { land, startOpen } from './open';
import { TabSession, type End, type Locks } from './session';
import type { TabStore } from './store';

export type Kind = 'terminal' | 'app';

export type Screen =
  | { s: 'busy' }
  | { s: 'used' }
  /** checking: a page the bfcache gave back, asking whether its session
   * lives (§8): what it shows stays mounted, covered, and takes nothing. */
  | { s: 'interstitial'; path: string; checking?: true }
  | { s: 'live'; checking?: true }
  | { s: 'ended'; end: End }
  /** openAgain: unavailable UNAVAILABLE_ROUNDS times in a row. */
  | { s: 'failed'; text: string; retryAt?: number; openAgain?: true };

export interface ShellDeps {
  cfg: TabConfig;
  landing: Landing;
  store: TabStore;
  api: TabApiLike;
  locks: Locks;
  /** This origin's localStorage, for the clear owed (null: refused). */
  storage: Storage | null;
  /** location.replace: retry()'s reload of / on this origin. */
  go: (url: string) => void;
  /** The bounce to the dashboard's /tab/<label>, across browsing context
   * groups: asked again while the page stays (lib/replace.ts), stuck if it
   * never left. Without it, go. */
  bounce?: (url: string, stuck: () => void) => void;
  now?: () => number;
  clear?: typeof clearOriginInFrame;
  /** Builds the frame (tests: a fake). */
  frameHost?: (kind: Kind, origin: string, title: string) => FrameHost;
}

/** How long the tab's copy question stays up: under a tab shell the frame
 * takes a raise only within PROGRAM_COPY.offerFor of its copy_ask (term.js,
 * ADR-0014 §9), so an Allow later would land on nothing. */
export const TAB_COPY_ASK_MS = 15_000;

export const FAILED_TEXT = {
  network: "Lem couldn't be reached. Check your connection and reload.",
  limited: 'This browser is sending Lem too many requests.',
  limitedNetwork: 'Your network is sending Lem too many requests. Others on it may be using Lem too.',
  mismatch: "This tab doesn't match what it was opened for. Open it again from Workspaces.",
  unavailable: "This tab isn't available right now. It tries again by itself.",
  stillUnavailable: "This tab still isn't available. It keeps trying, or you can open it again.",
  stuck: 'Lem could not open this in its own tab.',
} as const;

/** The first wait before an unavailable tab asks again, doubling to at most
 * RECOVER_MAX_MS (±20 %). */
export const RECOVER_MS = 5_000;
export const RECOVER_MAX_MS = 60_000;
/** Unavailable this many times in a row, the tab also offers Open again: a
 * key whose signature the CP no longer takes (its origin line changed)
 * never comes back by itself, and a new open's key does. */
export const UNAVAILABLE_ROUNDS = 3;

/** A not_found other than the token route's unknown_key: own tabs switched
 * off, or a signature the CP no longer takes. Never an end (§8). */
export function unavailable(e: unknown): boolean {
  return e instanceof ProblemError && e.problem.code === 'not_found';
}

/** "in 30 seconds", "in 2 minutes": a Retry-After's wait, in words. */
export function waitWords(seconds: number | null): string {
  if (seconds === null) return 'in a minute';
  if (seconds <= 1) return 'in a moment';
  if (seconds < 60) return `in ${seconds} seconds`;
  const m = Math.ceil(seconds / 60);
  return m === 1 ? 'in a minute' : `in ${m} minutes`;
}

/** The words of a failure, never the server's, and when Try again arms
 * (a limit's Retry-After), if it is one. */
export function failedText(e: unknown, now = Date.now()): { text: string; retryAt?: number } {
  if (e instanceof ProblemError && e.problem.code === 'rate_limited') {
    const who = e.problem.scope === 'network' ? FAILED_TEXT.limitedNetwork : FAILED_TEXT.limited;
    const after = e instanceof TabLimited ? e.retryAfter : null;
    return { text: `${who} Try again ${waitWords(after)}.`, retryAt: now + (after ?? 60) * 1000 };
  }
  if (unavailable(e)) return { text: FAILED_TEXT.unavailable };
  return { text: FAILED_TEXT.network };
}

/** me's resource as the connection driver takes it: an inventory item with
 * the fields it reads (kind, ID, label, an app's upstream). */
export function itemOf(me: TabMeResponse): InventoryItem {
  const label = me.resource_label ?? (me.kind === 'app' ? 'app' : 'terminal');
  const at = 0;
  if (me.kind === 'app') {
    if (me.upstream === undefined) throw new Error('no upstream for an app');
    return {
      ref: { kind: 'app', id: me.resource },
      label,
      created_at: at,
      updated_at: at,
      upstream: { kind: 'loopback', port: me.upstream.port, family: me.upstream.family },
      published: false,
      reachability: 'reachable',
    };
  }
  return {
    ref: { kind: 'terminal', id: me.resource },
    label,
    created_at: at,
    updated_at: at,
    state: 'running',
    attached: 0,
  };
}

/**
 * The frame's origin (ADR-0014 §3.2), from the tab session's IDs as the
 * Workspace computes it: null unless it is this host's own resource, the
 * same core, and its kind's prefix (a for an app, r for a terminal) agrees
 * with both the resource ID and the kind me states.
 */
export async function frameOriginFor(
  cfg: Pick<TabConfig, 'cpOrigin' | 'core' | 'suffix' | 'port'>,
  me: Pick<TabMeResponse, 'user_id' | 'machine_id' | 'resource' | 'kind'>,
): Promise<string | null> {
  const ids = {
    cpOrigin: cfg.cpOrigin,
    userId: me.user_id,
    machineId: me.machine_id,
    resourceId: me.resource,
  };
  let core: string;
  let prefix: 'a' | 'r';
  try {
    core = await originCore(ids);
    prefix = prefixFor(me.resource);
  } catch {
    return null;
  }
  if (core !== cfg.core || prefix !== (me.kind === 'app' ? 'a' : 'r')) return null;
  return labelOrigin(prefix, core, cfg.suffix, cfg.port);
}

/**
 * The shares whose Stop sharing this tab may show (§7.3): those its
 * presence names, in the owner's own tab only. A guest's tab takes none,
 * whatever an answer holds.
 */
export function sharesFor(
  me: Pick<TabMeResponse, 'share_id'>,
  p: Pick<PresenceResponse, 'shares'>,
): readonly TabShare[] {
  if (me.share_id !== undefined) return [];
  return p.shares ?? [];
}

/** Whether path may go to an app's init (the wire contract's init.path),
 * held to the schema here as the frame will. */
export function pathFits(me: TabMeResponse, path: string): boolean {
  if (me.kind !== 'app' || me.upstream === undefined) return false;
  try {
    validate(SCHEMA, 'frame', 'init', {
      v: 1,
      t: 'init',
      kind: 'app',
      user_id: me.user_id,
      machine_id: me.machine_id,
      resource_id: me.resource,
      upstream: { port: me.upstream.port, family: me.upstream.family },
      path,
    });
    return true;
  } catch (e) {
    if (e instanceof WireError) return false;
    throw e;
  }
}

export class TabShell {
  screen: Screen = { s: 'busy' };
  me: TabMeResponse | null = null;
  conn: ResourceConnection | null = null;
  copy: ProgramCopy | null = null;
  presence: PresenceStore | null = null;
  /**
   * The owner's tab's active shares, from its presence reads (§7.3): what
   * each person's Stop sharing names. A guest's tab never takes any.
   */
  shares: readonly TabShare[] = [];
  readonly session: TabSession;
  private socket: SignalingSocket | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;
  /** The path the page was loaded at, or the open's (in memory only). */
  private path: string | null = null;
  /** Before the page was ever live: an end then opens again by itself
   * where §4.2 step 1 says so. */
  private starting = true;
  private kind: Kind | null = null;
  private interstitial: ((path: string | undefined) => void) | null = null;
  /** Arms the terminal frame again if the page names it and no cover is up
   * (ADR-0015 §6.6); null: no frame. */
  private rearm: (() => void) | null = null;
  /** The frame's host while live; null: none. */
  private host: FrameHost | null = null;

  constructor(private readonly d: ShellDeps) {
    this.now = d.now ?? Date.now;
    this.session = new TabSession({
      origin: d.cfg.origin,
      api: d.api,
      store: d.store,
      locks: d.locks,
      now: this.now,
    });
    this.session.onEnd((e) => void this.ended(e));
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getScreen = (): Screen => this.screen;

  private readonly shareListeners = new Set<() => void>();

  subscribeShares = (fn: () => void): (() => void) => {
    this.shareListeners.add(fn);
    return () => this.shareListeners.delete(fn);
  };

  getShares = (): readonly TabShare[] => this.shares;

  private setShares(next: readonly TabShare[]): void {
    const key = (l: readonly TabShare[]) =>
      JSON.stringify(l.map((s) => [s.id, s.grantee_id, s.grantee_name ?? '']));
    if (key(next) === key(this.shares)) return;
    this.shares = next;
    for (const fn of [...this.shareListeners]) fn();
  }

  /** The owner's Stop sharing for one share (§7.3): the signed revoke. Only
   * a share the tab's own presence named; the CP refuses any other. */
  async stopSharing(shareId: string): Promise<void> {
    if (!this.shares.some((s) => s.id === shareId)) throw new Error('not a share of this tab');
    await this.session.revoke(shareId);
  }

  private set(s: Screen): void {
    this.screen = s;
    if (s.s === 'live' || s.s === 'interstitial') {
      this.recoverWait = RECOVER_MS;
      this.unavailableRounds = 0;
    }
    for (const fn of [...this.listeners]) fn();
  }

  private recoverWait = RECOVER_MS;
  private recoverTimer: ReturnType<typeof setTimeout> | null = null;
  private unavailableRounds = 0;

  private fail(e: unknown): void {
    if (!unavailable(e)) {
      this.set({ s: 'failed', ...failedText(e, this.now()) });
      return;
    }
    this.unavailableRounds++;
    this.set(
      this.unavailableRounds >= UNAVAILABLE_ROUNDS
        ? { s: 'failed', text: FAILED_TEXT.stillUnavailable, openAgain: true }
        : { s: 'failed', ...failedText(e, this.now()) },
    );
    if (this.recoverTimer !== null) return;
    // Not available (own tabs off): asked again by itself, backing off;
    // nothing was ended, cleared or forgotten.
    const wait = this.recoverWait * (0.8 + 0.4 * Math.random());
    this.recoverWait = Math.min(this.recoverWait * 2, RECOVER_MAX_MS);
    this.recoverTimer = setTimeout(() => {
      this.recoverTimer = null;
      this.set({ s: 'busy' });
      void this.resume();
    }, wait);
  }

  /** Try again after a limit: the page loads again at /, which asks again. */
  retry(): void {
    this.d.go('/');
  }

  /** The page's whole course from its load. */
  async run(): Promise<void> {
    try {
      await this.payClear();
      const l = this.d.landing;
      if (l.kind === 'start') return await this.open(null, l.w);
      if (l.kind === 'land') {
        const r = await land(
          {
            origin: this.d.cfg.origin,
            api: this.d.api,
            store: this.d.store,
            locks: this.d.locks,
            session: this.session,
            now: this.now(),
          },
          l.i,
          l.c,
        );
        if (r.state !== 'live') return this.set({ s: 'used' });
        this.path = r.path;
        return await this.live();
      }
      this.path = l.kind === 'deep' ? l.path : null;
    } catch (e) {
      return this.fail(e);
    }
    await this.resume();
  }

  /** With the page's path known: its current key's session, then its
   * resource; or a new open. Also what a tab not available asks again. */
  private async resume(): Promise<void> {
    try {
      if ((await this.d.store.current()) === null) return await this.open(this.path, null);
      const out = await this.session.refresh();
      if (out.state === 'live') await this.live();
    } catch (e) {
      this.fail(e);
    }
  }

  /** A new open (§4.2 steps 1-3): the record, then the bounce. Also the
   * end screens' Sign in and Open again. */
  async open(path: string | null = null, w: string | null = null): Promise<void> {
    // The page is leaving: no retry may ask again on it (PR #260 review, S3-B).
    if (this.recoverTimer !== null) clearTimeout(this.recoverTimer);
    this.recoverTimer = null;
    this.set({ s: 'busy' });
    const url = await startOpen(this.d.store, {
      cpOrigin: this.d.cfg.cpOrigin,
      label: this.d.cfg.label,
      path,
      w,
      now: this.now(),
    });
    const stuck = () => this.set({ s: 'failed', text: FAILED_TEXT.stuck, openAgain: true });
    if (this.d.bounce === undefined) this.d.go(url);
    else this.d.bounce(url, stuck);
  }

  /** A clear an earlier end left owed (marked before it began). */
  private async payClear(): Promise<void> {
    if (!clearOwed(this.d.storage)) return;
    const cur = await this.d.store.current();
    if (cur?.kind === 'terminal') clearPaid(this.d.storage);
    else await clearApp(this.d.storage, this.d.cfg.core, this.d.cfg.suffix, this.d.cfg.port, this.d.clear);
  }

  /** The tab session is live: its resource, then its frame. */
  private async live(): Promise<void> {
    const me = await this.session.me();
    const origin = await frameOriginFor(this.d.cfg, me);
    if (origin === null) return this.set({ s: 'failed', text: FAILED_TEXT.mismatch });
    // The kind only once this host is me's: a kind that disagrees with the
    // host would be carried to every later key (N4).
    const cur = await this.d.store.current();
    if (cur !== null) await this.d.store.setKind(cur.jkt, me.kind);
    this.kind = me.kind;
    this.me = me;
    document.title = `${resourceName(me)} · ${machineName(me)}`;
    homeScreenName(resourceName(me));
    // §6: an app's path only after the interstitial's click; a terminal
    // takes none (§9).
    let path: string | undefined;
    if (me.kind === 'app' && this.path !== null && pathFits(me, this.path)) {
      const chosen = new Promise<string | undefined>((resolve) => {
        this.interstitial = resolve;
      });
      this.set({ s: 'interstitial', path: this.path });
      path = await chosen;
    }
    this.path = null;
    if (this.session.ended !== null) return;
    this.mount(me, origin, path);
  }

  /** The interstitial's answer: its path, or the front page. */
  choose(open: boolean): void {
    const fn = this.interstitial;
    const path = this.screen.s === 'interstitial' ? this.screen.path : undefined;
    this.interstitial = null;
    fn?.(open ? path : undefined);
  }

  private mount(me: TabMeResponse, origin: string, path: string | undefined): void {
    const guest = me.share_id !== undefined;
    this.socket = new SignalingSocket({
      url: `${this.d.cfg.origin.replace(/^https:/, 'wss:')}/__lem/tab/signaling`,
      auth: (nonce) => this.session.socketAuth(nonce),
      onCopy: (c) => this.copy?.lower(me.machine_id, c),
    });
    // 4001: the tab session ended; the token route says why (§8).
    this.socket.onClose((code) => {
      if (code === 4001) void this.session.refresh().catch(() => {});
    });
    if (!guest) {
      // Program copy for this tab's page only (§9): the tab session's mode,
      // nothing stored on a label host.
      this.copy = new ProgramCopy(null, me.user_id, { askFor: TAB_COPY_ASK_MS });
      this.copy.set(me.machine_id, me.copy);
    }
    const read = async () => {
      const p = await this.session.presence();
      this.setShares(sharesFor(me, p));
      return p;
    };
    this.presence = new PresenceStore({ machinePresence: read, sharedPresence: read }, me.user_id);
    const resource = itemOf(me);
    const host = (this.d.frameHost ?? ((k, o, t) => new FrameHost(k, o, t)))(
      me.kind,
      origin,
      FrameHost.title(me.kind, resource.label),
    );
    // A terminal arms itself by a press in it, or by this page's word
    // (ADR-0015 §6.6). This page holds no other frame that could push the
    // keys into it, so its window taking them is the user's (back from
    // another window, the cover of a restore gone): armed again while the
    // page names the frame and no cover is up.
    const rearm = () => {
      const s = this.screen;
      const live = (s.s === 'live' || s.s === 'interstitial') && s.checking !== true;
      if (live && document.activeElement === host.el) host.rearm();
    };
    host.onKeys = (has) => {
      if (has) rearm();
    };
    this.rearm = rearm;
    this.host = host;
    this.conn = new ResourceConnection({
      cpOrigin: this.d.cfg.cpOrigin,
      build: this.d.cfg.build,
      userId: me.user_id,
      machineId: me.machine_id,
      ...(me.engine_version === undefined ? {} : { engineVersion: me.engine_version }),
      resource,
      api: this.session.connectionApi(me.machine_id),
      signaling: this.socket,
      host,
      limiter: new ReconnectLimiter(),
      ...(guest ? { guest: { shareId: me.share_id ?? '' } } : this.copy === null ? {} : { copy: this.copy }),
      ...(path === undefined ? {} : { path }),
    });
    this.starting = false;
    this.set({ s: 'live' });
  }

  /** The frame's element (null: none): whether it has the keys is the
   * page's reading (document.activeElement). */
  get frame(): HTMLIFrameElement | null {
    return this.host?.el ?? null;
  }

  /** The page's own give to its frame (FrameHost.focus): after the bar's
   * Connection dialog closes, if the frame had the keys when it was opened.
   * Not under a restore's cover. */
  giveKeys(): void {
    const s = this.screen;
    if (s.s !== 'live' && s.s !== 'interstitial') return;
    if (s.checking === true) return;
    this.host?.focus();
  }

  /** The bar's Program copy switch (§9): off pauses program copy in this
   * tab's page, on gives back the mode it paused (never more). */
  programCopy(on: boolean): void {
    if (this.me !== null) this.copy?.pause(this.me.machine_id, !on);
  }

  /** The bfcache gave the page back (pageshow persisted): it asks again
   * whether its session lives before showing anything (§8). */
  async shown(): Promise<void> {
    const now = this.screen;
    if (now.s !== 'live' && now.s !== 'interstitial') return;
    // What a good answer puts back is the page uncovered, even when a
    // second restore lands during the first one's check (N2).
    const before: Screen = now.s === 'live' ? { s: 'live' } : { s: 'interstitial', path: now.path };
    // Covered, not unmounted: the frame, its connection and an app's path
    // stay as they were (a remount would start a second connection and
    // post init with the path again, unclicked: S3-3).
    this.set({ ...before, checking: true });
    try {
      const out = await this.session.refresh();
      if (out.state === 'live' && this.screen.s === before.s) {
        this.set(before);
        // The frame's word while the cover was up was refused, and it does
        // not ask again: armed now, if the page still names it (review of
        // f30f65a9, R3-S3-1).
        this.rearm?.();
      }
    } catch (e) {
      this.fail(e);
    }
  }

  private teardown(): void {
    if (this.recoverTimer !== null) clearTimeout(this.recoverTimer);
    this.recoverTimer = null;
    this.interstitial = null;
    this.rearm = null;
    this.host = null;
    this.conn?.close('signout');
    this.conn = null;
    this.socket?.close();
    this.socket = null;
    this.presence?.close();
    this.presence = null;
    this.setShares([]);
    this.copy?.close();
    this.copy = null;
  }

  /** §8: what an end does, then what it shows. */
  private async ended(e: End): Promise<void> {
    this.teardown();
    try {
      const cur = await this.d.store.current();
      // A key no tab session held: forgotten, and cleared after.
      if (e.state === 'unknown' && cur !== null) await this.d.store.dropCurrent(cur.jkt);
      // The kind is noted (on every key this origin held, store.ts) before
      // any frame mounts: unknown, nothing was ever framed here, and an
      // app's clear framed for a terminal's host could never finish
      // (S3-7). A terminal holds nothing to clear.
      const kind = this.kind ?? cur?.kind;
      if (endClears(e) && kind !== undefined) {
        if (kind === 'terminal') clearPaid(this.d.storage);
        else
          await clearApp(this.d.storage, this.d.cfg.core, this.d.cfg.suffix, this.d.cfg.port, this.d.clear);
      }
      // §4.2 step 1: a load with no live tab session starts an open; the
      // ends that need a click (Sign in) or say something stay.
      if (this.starting && (e.state === 'none' || e.state === 'rekeyed' || e.state === 'unknown'))
        return await this.open(this.path, null);
    } catch (err) {
      return this.fail(err);
    }
    this.set({ s: 'ended', end: e });
  }

  /** What kind the page opened, once known. */
  get resourceKind(): Kind | null {
    return this.kind;
  }
}

/** The pageshow re-check (§8, §3.3): a page the bfcache gives back asks
 * whether its session lives before it shows anything. */
export function watchShown(target: Pick<Window, 'addEventListener'>, shell: Pick<TabShell, 'shown'>): void {
  target.addEventListener('pageshow', (e) => {
    if (e.persisted) void shell.shown();
  });
}

/** The resource's name as text (never markup: React sets it as text). */
/** The name Add to Home Screen gives the icon (tab.html's
 * apple-mobile-web-app-title, "Lem" until now): the resource's, as the
 * title starts with it. */
export function homeScreenName(name: string): void {
  document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute('content', name);
}

export function resourceName(me: TabMeResponse): string {
  return plain(me.resource_label ?? '') || (me.kind === 'app' ? 'App' : 'Terminal');
}

/** The machine's alias, as the bar shows it after the resource. */
export function machineAlias(me: TabMeResponse): string {
  return plain(me.machine_alias ?? '') || 'a machine';
}

/** The machine as the page's title names it: "nas", or "Alice's nas" for a
 * share (the title has no mark to say whose). */
export function machineName(me: TabMeResponse): string {
  const alias = machineAlias(me);
  if (me.share_id === undefined) return alias;
  return `${plain(me.owner_name ?? '') || 'Someone'}'s ${alias}`;
}

/** The signed-in account, as the bar names it. */
export function accountName(me: TabMeResponse): string {
  return plain(me.account_name) || 'Your account';
}
