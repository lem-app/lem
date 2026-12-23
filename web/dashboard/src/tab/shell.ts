// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A clear owed from an earlier end runs before any open or frame.
// The frame is posted init and the connection messages only: never the token, a key, a signature, a
// nonce, a code or an open's secret.

import { ProblemError } from '@/api/client';
import { SignalingSocket } from '@/api/signaling';
import type { InventoryItem, PresenceResponse, TabMeResponse, TabShare } from '@/api/types';
import { SCHEMA } from '@/api/wire';
import { marksOthers, typistFact, type TypistFact } from '@/lib/agent-others';
import { PresenceStore } from '@/lib/presence-store';
import { guestMachine, plain } from '@/lib/sharing';
import { STOP_TEXT } from '@/lock/stop';
import { isShort, tabLock } from '@/lock/tab';
import { ResourceConnection } from '@/runtime/connection';
import { FrameHost } from '@/runtime/frame-host';
import { ProgramCopy } from '@/runtime/program-copy';
import { ReconnectLimiter } from '@/runtime/reconnect';
import { clearOriginInFrame } from '@/session/signout';
import { labelOrigin, originCore, prefixFor } from '@lem/runtime/lem-label.js';
import { validate, WireError } from '@lem/runtime/lem-wire.js';
import type { AppPage } from '@/api/types';
import { AT_KEY, encodeAt, splitTarget, type Landing } from './address';
import { TabLimited, type TabApiLike } from './api';
import { clearApp, clearOwed, clearPaid, endClears } from './clear';
import type { TabConfig } from './config';
import { land, startOpen } from './open';
import { thisRun } from './run';
import { TabSession, type End, type Locks } from './session';
import type { Held, TabStore } from './store';

export type Kind = 'terminal' | 'app';

export type Screen =
  | { s: 'busy' }
  | { s: 'used' }
  | { s: 'interstitial'; path: string; checking?: true }
  | { s: 'live'; checking?: true }
  | { s: 'ended'; end: End }
  | { s: 'failed'; text: string; retryAt?: number; openAgain?: true };

export interface ShellDeps {
  cfg: TabConfig;
  landing: Landing;
  store: TabStore;
  api: TabApiLike;
  locks: Locks;
  storage: Storage | null;
  go: (url: string) => void;
  bounce?: (url: string, stuck: () => void) => void;
  now?: () => number;
  clear?: typeof clearOriginInFrame;
  frameHost?: (kind: Kind, origin: string, title: string) => FrameHost;
  // This tab's own: where an app tab keeps the #at it wrote, and its address.
  tabStorage?: Storage | null;
  hist?: Pick<History, 'replaceState'>;
  loc?: Pick<Location, 'hash'>;
}

// The frame takes a raise only within PROGRAM_COPY.offerFor of its copy_ask (term.js), so an Allow
// later would land on nothing.
export const TAB_COPY_ASK_MS = 15_000;

export const FAILED_TEXT = {
  network: "Lem couldn't be reached. Check your connection and reload.",
  limited: 'This browser is sending Lem too many requests.',
  limitedNetwork: 'Your network is sending Lem too many requests. Others on it may be using Lem too.',
  mismatch: "This tab doesn't match what it was opened for. Open it again from Workspaces.",
  unavailable: "This tab isn't available right now. It tries again by itself.",
  stillUnavailable: "This tab still isn't available. It keeps trying, or you can open it again.",
  stuck: 'Lem could not open this in its own tab.',
  storage: STOP_TEXT.storage,
} as const;

export const RECOVER_MS = 5_000;
export const RECOVER_MAX_MS = 60_000;
// A key whose signature the CP no longer takes never comes back by itself; a new open's key does.
export const UNAVAILABLE_ROUNDS = 3;

export function unavailable(e: unknown): boolean {
  return e instanceof ProblemError && e.problem.code === 'not_found';
}

export function waitWords(seconds: number | null): string {
  if (seconds === null) return 'in a minute';
  if (seconds <= 1) return 'in a moment';
  if (seconds < 60) return `in ${seconds} seconds`;
  const m = Math.ceil(seconds / 60);
  return m === 1 ? 'in a minute' : `in ${m} minutes`;
}

export function failedText(e: unknown, now = Date.now()): { text: string; retryAt?: number } {
  if (e instanceof ProblemError && e.problem.code === 'rate_limited') {
    const who = e.problem.scope === 'network' ? FAILED_TEXT.limitedNetwork : FAILED_TEXT.limited;
    const after = e instanceof TabLimited ? e.retryAfter : null;
    return { text: `${who} Try again ${waitWords(after)}.`, retryAt: now + (after ?? 60) * 1000 };
  }
  if (unavailable(e)) return { text: FAILED_TEXT.unavailable };
  return { text: FAILED_TEXT.network };
}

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

// Null unless it is this host's own resource: the same core, and the kind's prefix (a app, r
// terminal)
// agrees with both the resource ID and the kind me states.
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

function namesSame({ handover: h }: Held, me: TabMeResponse): boolean {
  return h.machineId === me.machine_id && h.resource === me.resource && h.accountId === me.user_id;
}

// A guest's tab takes none, whatever an answer holds.
export function sharesFor(
  me: Pick<TabMeResponse, 'share_id'>,
  p: Pick<PresenceResponse, 'shares'>,
): readonly TabShare[] {
  if (me.share_id !== undefined) return [];
  return p.shares ?? [];
}

// What the owner's tab's presence says of its terminal, by the dashboard's rule: a presence that
// was not read is not known.
export function presenceFact(p: Pick<PresenceResponse, 'shares' | 'typist_connected'> | null): TypistFact {
  if (p === null) return 'unknown';
  return typistFact(
    p.typist_connected,
    (p.shares ?? []).some((s) => s.role === 'terminal.typist'),
  );
}

// Whether this tab's Agent view marks the messages it did not send.
export function othersTypeIn(me: Pick<TabMeResponse, 'share_id'>, fact: TypistFact): boolean {
  return marksOthers(me.share_id !== undefined, fact);
}

// Held to the wire schema here, as the frame will hold it. target: path and query, then the
// fragment.
export function pathFits(me: TabMeResponse, target: string): boolean {
  if (me.kind !== 'app' || me.upstream === undefined) return false;
  const { path, hash } = splitTarget(target);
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
      ...(hash === undefined ? {} : { hash }),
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
  shares: readonly TabShare[] = [];
  // Of the owner's tab's terminal; none until its presence is first read.
  private fact: TypistFact = 'none';
  readonly session: TabSession;
  private socket: SignalingSocket | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;
  private path: string | null = null;
  // The path is this tab's own #at: a reload in the same tab opens it without asking.
  private restore = false;
  private starting = true;
  private kind: Kind | null = null;
  private interstitial: ((path: string | undefined) => void) | null = null;
  private rearm: (() => void) | null = null;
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

  private setFact(next: TypistFact): void {
    if (next === this.fact) return;
    this.fact = next;
    if (this.me?.kind === 'terminal') this.host?.agentOthers(othersTypeIn(this.me, next));
  }

  // Only a share the tab's own presence named; the CP refuses any other.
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
    const wait = this.recoverWait * (0.8 + 0.4 * Math.random());
    this.recoverWait = Math.min(this.recoverWait * 2, RECOVER_MAX_MS);
    this.recoverTimer = setTimeout(() => {
      this.recoverTimer = null;
      this.set({ s: 'busy' });
      void this.resume();
    }, wait);
  }

  retry(): void {
    this.d.go('/');
  }

  async run(): Promise<void> {
    try {
      await this.payClear();
      const l = this.d.landing;
      if (l.kind === 'start') return await this.open(null, l.w, l.lock === undefined ? {} : { lock: l.lock });
      if (l.kind === 'land') {
        const r = await land(
          {
            origin: this.d.cfg.origin,
            core: this.d.cfg.core,
            api: this.d.api,
            store: this.d.store,
            locks: this.d.locks,
            session: this.session,
            now: this.now(),
          },
          l.i,
          l.c,
          l.lock,
          l.name,
        );
        if (r.state !== 'live') return this.set({ s: 'used' });
        this.path = r.path;
        return await this.live();
      }
      this.path = l.kind === 'deep' ? l.path : null;
      this.restore = l.kind === 'deep' && l.restore === true;
    } catch (e) {
      return this.fail(e);
    }
    await this.resume();
  }

  private async resume(): Promise<void> {
    try {
      if ((await this.d.store.current()) === null) return await this.open(this.path, null);
      const out = await this.session.refresh();
      if (out.state === 'live') await this.live();
    } catch (e) {
      this.fail(e);
    }
  }

  // refused: the machine turned this tab away for a lock.
  async open(
    path: string | null = null,
    w: string | null = null,
    more: { lock?: { r: string | null }; refused?: true } = {},
  ): Promise<void> {
    if (this.recoverTimer !== null) clearTimeout(this.recoverTimer);
    this.recoverTimer = null;
    this.set({ s: 'busy' });
    const url = await startOpen(this.d.store, {
      cpOrigin: this.d.cfg.cpOrigin,
      label: this.d.cfg.label,
      path,
      w,
      now: this.now(),
      ...more,
    });
    const stuck = () => this.set({ s: 'failed', text: FAILED_TEXT.stuck, openAgain: true });
    if (this.d.bounce === undefined) this.d.go(url);
    else this.d.bounce(url, stuck);
  }

  private async payClear(): Promise<void> {
    if (!clearOwed(this.d.storage)) return;
    const cur = await this.d.store.current();
    if (cur?.kind === 'terminal') clearPaid(this.d.storage);
    else await clearApp(this.d.storage, this.d.cfg.core, this.d.cfg.suffix, this.d.cfg.port, this.d.clear);
  }

  private async live(): Promise<void> {
    const told = await this.session.me();
    const name = told.share_id === undefined ? await this.d.store.name().catch(() => null) : null;
    const me = name === null ? told : { ...told, resource_label: name };
    const origin = await frameOriginFor(this.d.cfg, me);
    if (origin === null) return this.set({ s: 'failed', text: FAILED_TEXT.mismatch });
    let held: Held | null;
    try {
      held = await this.d.store.held();
      if (held !== null && isShort(held.handover) && (held.run === undefined || held.run !== thisRun())) {
        await this.d.store.letGo();
        held = await this.d.store.held();
      }
    } catch {
      // It may hold a key that the machine named here does not have.
      return this.set({ s: 'failed', text: FAILED_TEXT.storage });
    }
    if (held !== null && !namesSame(held, me)) return this.set({ s: 'failed', text: FAILED_TEXT.mismatch });
    // The kind only once this host is me's: a kind that disagrees with the host would be carried to
    // every later key.
    const cur = await this.d.store.current();
    if (cur !== null) await this.d.store.setKind(cur.jkt, me.kind);
    this.kind = me.kind;
    this.me = me;
    document.title = `${resourceName(me)} · ${machineName(me)}`;
    homeScreenName(resourceName(me));
    // An app's path only after the interstitial's click, or as this tab's own #at on a reload in
    // it; a terminal takes none.
    let path: string | undefined;
    if (me.kind === 'app' && this.path !== null && pathFits(me, this.path)) {
      if (this.restore) path = this.path;
      else {
        const chosen = new Promise<string | undefined>((resolve) => {
          this.interstitial = resolve;
        });
        this.set({ s: 'interstitial', path: this.path });
        path = await chosen;
      }
    }
    this.path = null;
    this.restore = false;
    if (this.session.ended !== null) return;
    this.mount(me, origin, path, held);
  }

  choose(open: boolean): void {
    const fn = this.interstitial;
    const path = this.screen.s === 'interstitial' ? this.screen.path : undefined;
    this.interstitial = null;
    fn?.(open ? path : undefined);
  }

  private mount(me: TabMeResponse, origin: string, path: string | undefined, held: Held | null): void {
    const guest = me.share_id !== undefined;
    this.socket = new SignalingSocket({
      url: `${this.d.cfg.origin.replace(/^https:/, 'wss:')}/__lem/tab/signaling`,
      auth: (nonce) => this.session.socketAuth(nonce),
      onCopy: (c) => this.copy?.lower(me.machine_id, c),
    });
    // 4001: the tab session ended; the token route says why.
    this.socket.onClose((code) => {
      if (code === 4001) void this.session.refresh().catch(() => {});
    });
    if (!guest) {
      // Nothing stored on a label host.
      this.copy = new ProgramCopy(null, me.user_id, { askFor: TAB_COPY_ASK_MS });
      this.copy.set(me.machine_id, me.copy);
    }
    const read = async () => {
      let p: PresenceResponse;
      try {
        p = await this.session.presence();
      } catch (e) {
        this.setFact(presenceFact(null));
        throw e;
      }
      this.setShares(sharesFor(me, p));
      this.setFact(presenceFact(p));
      return p;
    };
    this.presence = new PresenceStore({ machinePresence: read, sharedPresence: read }, me.user_id);
    const resource = itemOf(me);
    const host = (this.d.frameHost ?? ((k, o, t) => new FrameHost(k, o, t)))(
      me.kind,
      origin,
      FrameHost.title(me.kind, resource.label),
    );
    // This page holds no other frame that could push the keys into it, so its window taking them is
    // the user's own act.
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
    if (me.kind === 'terminal') host.agentOthers(othersTypeIn(me, this.fact));
    if (me.kind === 'app') host.onAt = (page) => this.mirror(page);
    const first = path === undefined ? undefined : splitTarget(path);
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
      // What is held applies whatever me says: that this is somebody else's share is the control
      // plane's word, and must not free the machine from its key.
      ...(held !== null
        ? { lock: tabLock(held.handover, held.key) }
        : guest
          ? {}
          : { lock: tabLock(null, null) }),
      ...(guest ? { guest: { shareId: me.share_id ?? '' } } : this.copy === null ? {} : { copy: this.copy }),
      ...(first === undefined ? {} : { path: first.path }),
      ...(first?.hash === undefined ? {} : { hash: first.hash }),
    });
    this.starting = false;
    this.set({ s: 'live' });
  }

  // Where the app is, as its frame says: into this tab's address as #at, replacing the entry
  // (history keeps the app's own entries), and into this tab's sessionStorage, which a reload in
  // the same tab compares it with. App script can forge it: it names only a page of this app, which
  // the app can open itself, and nothing is taken from it but this tab's own later restore, which
  // holds it to the wire's rule again. Never the path or query: a reload asks the host for / alone.
  private mirror(page: AppPage): void {
    if (this.host === null || this.screen.s !== 'live') return;
    if (page.path === '/' && page.hash === undefined) return this.clearAt();
    const raw =
      this.me === null || !pathFits(this.me, page.path + (page.hash ?? ''))
        ? null
        : encodeAt(page.path, page.hash);
    if (raw === null) return;
    const { hist, loc } = this.address();
    if (loc !== null && hist !== null && loc.hash !== `#at=${raw}`)
      hist.replaceState(null, '', `/#at=${raw}`);
    try {
      this.d.tabStorage?.setItem(AT_KEY, raw);
    } catch {
      // Not kept: a reload asks.
    }
  }

  private address(): { hist: Pick<History, 'replaceState'> | null; loc: Pick<Location, 'hash'> | null } {
    return {
      hist: this.d.hist ?? (typeof history === 'undefined' ? null : history),
      loc: this.d.loc ?? (typeof location === 'undefined' ? null : location),
    };
  }

  private clearAt(): void {
    const { hist, loc } = this.address();
    if (loc !== null && hist !== null && loc.hash !== '') hist.replaceState(null, '', '/');
    try {
      this.d.tabStorage?.removeItem(AT_KEY);
    } catch {
      // Nothing kept.
    }
  }

  get frame(): HTMLIFrameElement | null {
    return this.host?.el ?? null;
  }

  giveKeys(): void {
    const s = this.screen;
    if (s.s !== 'live' && s.s !== 'interstitial') return;
    if (s.checking === true) return;
    this.host?.focus();
  }

  programCopy(on: boolean): void {
    if (this.me !== null) this.copy?.pause(this.me.machine_id, !on);
  }

  async shown(): Promise<void> {
    const now = this.screen;
    if (now.s !== 'live' && now.s !== 'interstitial') return;
    // A good answer uncovers the page, even when a second restore lands during the first one's
    // check.
    const before: Screen = now.s === 'live' ? { s: 'live' } : { s: 'interstitial', path: now.path };
    // Covered, not unmounted: a remount would start a second connection and post init with the path
    // again, unclicked.
    this.set({ ...before, checking: true });
    try {
      const out = await this.session.refresh();
      if (out.state === 'live' && this.screen.s === before.s) {
        this.set(before);
        // The frame's word while the cover was up was refused, and it does not ask again.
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
    if (this.host !== null) this.host.onAt = null;
    this.host = null;
    this.conn?.close('signout');
    this.conn = null;
    this.socket?.close();
    this.socket = null;
    this.presence?.close();
    this.presence = null;
    this.setShares([]);
    this.fact = 'none';
    this.copy?.close();
    this.copy = null;
  }

  private async ended(e: End): Promise<void> {
    this.teardown();
    // Ended, removed or signed out: the page it names is no one's to open again here.
    this.clearAt();
    try {
      // Never the machine's key: these ends are the control plane's word, and it must not be able to
      // make this tab forget which machine is the right one.
      if (e.state === 'signed_out' || e.state === 'unknown') await this.d.store.letGo();
      const cur = await this.d.store.current();
      if (e.state === 'unknown' && cur !== null) await this.d.store.dropCurrent(cur.jkt);
      // The kind is noted before any frame mounts: for unknown, nothing was ever framed here,
      // and an app's clear framed for a terminal's host could never finish.
      const kind = this.kind ?? cur?.kind;
      if (endClears(e) && kind !== undefined) {
        if (kind === 'terminal') clearPaid(this.d.storage);
        else
          await clearApp(this.d.storage, this.d.cfg.core, this.d.cfg.suffix, this.d.cfg.port, this.d.clear);
      }
      if (this.starting && (e.state === 'none' || e.state === 'rekeyed' || e.state === 'unknown'))
        return await this.open(this.path, null);
    } catch (err) {
      return this.fail(err);
    }
    this.set({ s: 'ended', end: e });
  }

  get resourceKind(): Kind | null {
    return this.kind;
  }
}

export function watchShown(target: Pick<Window, 'addEventListener'>, shell: Pick<TabShell, 'shown'>): void {
  target.addEventListener('pageshow', (e) => {
    if (e.persisted) void shell.shown();
  });
}

export function homeScreenName(name: string): void {
  document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute('content', name);
}

export function resourceName(me: TabMeResponse): string {
  return plain(me.resource_label ?? '') || (me.kind === 'app' ? 'App' : 'Terminal');
}

export function machineAlias(me: TabMeResponse): string {
  if (me.share_id !== undefined) return guestMachine(me.machine_alias, me.owner_name);
  return plain(me.machine_alias ?? '') || 'a machine';
}

export function machineName(me: TabMeResponse): string {
  const alias = machineAlias(me);
  if (me.share_id === undefined || plain(me.machine_alias ?? '') === '') return alias;
  return `${plain(me.owner_name ?? '') || 'Someone'}'s ${alias}`;
}

export function accountName(me: TabMeResponse): string {
  return plain(me.account_name) || 'Your account';
}
