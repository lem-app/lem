// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The dashboard decides; the frame only executes. No frame message requests a permit, reconnects
// or restarts: app script can forge them, so a frame's word is display only. A terminal frame's
// silence (no pong, runtime/liveness.ts) does get it loaded again: each such reload is one of the
// resource's few reconnects, and past them the frame is taken down. An app's silence, which its
// script can bring about, only shows in the header. The host's offer is
// verified before the frame sees it, and the frame's answer must carry the permit's fp_b.
// The relay fallback stops only on the CP's established and the frame's open together: an
// established connection whose data channel never opens has nothing else to end it.

import {
  bytesEqual,
  decodeBase64Url,
  parseSdpFingerprint,
  verifyOffer,
  ProtocolError,
} from '@lem/runtime/lem-protocol.js';
import { relayTiers, udpAnswers } from '@lem/runtime/lem-frame.js';
import { ProblemError, type Api } from '@/api/client';
import { newerEngineNeeded } from '@/lib/engine-features';
import { parseVersion } from '@/lib/engine-version';
import { LockStop, STOP_TEXT, type Stop } from '@/lock/stop';
import { actionFor, type ConnectionLock } from '@/lock/tab';
import { SESSION_ENDED, USER_MISMATCH, type CidMessage, type Signaling } from '@/api/signaling';
import type {
  ConnectionCreateResponse,
  FrameIn,
  FrameInit,
  IceServer,
  InventoryItem,
  LockCode,
  MachineListResponse,
  MachineSummary,
  ProblemCode,
  Transport,
} from '@/api/types';
import type { FrameHostLike } from './frame-host';
import { Liveness } from './liveness';
import type { StartQueue, Turn } from './pacing';
import type { ProgramCopy } from './program-copy';
import { MACHINE_OFFLINE, ReconnectLimiter, resourceKey } from './reconnect';
import type { FrameScreen, TerminalScreen } from './saved-screens';
import { currentLook } from './term-look';

export const MAX_ICE = 100;
// A pane that waits for nothing more: what it shows now is its own words.
const STOPPED: ReadonlySet<ConnStatus> = new Set([
  'closed',
  'failed',
  'identity_failed',
  'limited',
  'offline',
]);
const FP_TIMEOUT_MS = 10_000;
const READY_TIMEOUT_MS = 15_000;
const READY_AFTER_LOAD_MS = 1_000;
// How often a frame that made no certificate is loaded again before the pane says so.
export const CERT_RETRIES = 2;

class NoCertificate extends Error {}
class GivenUp extends Error {}
// The host lease: its host has ended the connection by then.
export const LOST_MAX_MS = 300_000;
export const RECHECK_MS = 1_000;
const RECHECK_MAX_MS = 8_000;
export const CHECK_TIMEOUT_MS = 5_000;
// Every page reopens its socket at once after a CP restart: spread their checks.
export const OPEN_JITTER_MS = 2_000;
// A page shown this recently, or back online, is no part of that crowd.
export const BACK_MS = 10_000;
// A phone just unlocked says it is offline until its radio is up.
export const WAKE_MS = 2_000;
const SHARE_MS = 1_000;
// 12 + 4 + 10 s stays inside the host's ICE failure (about 30 s) and Firefox's DTLS close (about 25
// s).
export const RESTART_START_MS = 12_000;
export const RESTART_ACCEPT_MS = 4_000;
export const RESTART_TIMEOUT_MS = 10_000;
export const RESTART_EVERY_MS = 5_000;
export const RESTARTS_MAX = 6;
export const RESTARTS_WINDOW_MS = 300_000;
const HINT_HEARTBEAT_MS = 5_000;
// The browser's own ICE has failed by then; a frame (app script) cannot hold the status longer.
export const HINT_MAX_MS = 30_000;
const SIGN_STALE_MS = RESTART_START_MS + RESTART_ACCEPT_MS + RESTART_TIMEOUT_MS;

export type ConnStatus =
  | 'loading'
  | 'connecting'
  | 'open'
  | 'closed'
  | 'failed'
  | 'identity_failed'
  | 'limited'
  | 'offline'
  | 'stale'
  | 'stopped';

export const STOPPED_TEXT = 'This pane stopped responding';
export const RESTARTED_TEXT = 'This pane stopped and was restarted';
// The restarted note stays until the new frame has answered this many pings.
const RESTARTED_PONGS = 2;
// How soon the Stopped pane asks the limit again when its timer came before a reconnect was free.
const FREE_AGAIN_MS = 250;
// In one RECONNECT_WINDOW_MS. A press takes two at most, and a third where the machine lacked a Change.
const LOCK_REFUSALS = 6;
// How long a pane goes on waiting its turn while the control plane answers every request of its
// own with rate_limited. Past it the pane says so and stops asking: a limit that lasts this long
// is not this page's own burst, and nobody is told anything by a pane that waits for ever.
export const LIMITED_MAX_MS = 120_000;
export const LIMITED_TEXT = 'Too many connections are starting; try again in a few minutes.';
// The control plane said how long until it may answer (the relay credential limit): the pane waits
// that long and asks again, spending no reconnect on a limit that cannot clear sooner.
export const MINT_WAIT_TEXT = 'Too many connections at once; waiting to reconnect.';
// The control plane's limit window is ten minutes: a pane told to wait for longer than that in all
// is not waiting out that limit, and stops as LIMITED_MAX_MS's does.
export const MINT_WAIT_MAX_MS = 15 * 60_000;

export interface ConnSnapshot {
  status: ConnStatus;
  path: 'direct' | 'relay' | null;
  transport: Transport;
  reconnectsLeft: number;
  detail: string;
  reauth?: true;
  view?: true;
  viewSize?: { cols: number; rows: number };
  viewEnd?: 'refused' | 'ended';
  revoked?: true;
  // Forgeable by the app's script: display only.
  content?: 'loading' | 'loaded' | 'failed';
  reconnecting?: true;
  // The terminal still shows the last connection's screen. Forgeable by its frame: display only.
  kept?: true;
  // The frame left a ping unanswered. Only ever while open.
  unresponsive?: true;
  // The frame went silent and was loaded again, by the dashboard and not by a click.
  restarted?: true;
  // It is being made by the relay alone, so it needs a place there.
  needsRelay?: true;
  // Seconds until this pane's turn to connect, while it waits for one.
  wait?: number;
  // Lock kept it from connecting: which card or line to show in its place.
  lock?: Stop;
  // The control plane gave no permit for a list. retryAfter: the seconds it said to wait, if it did.
  refused?: { code: ProblemCode; retryAfter: number | null };
}

// A guest permit that does not say its mode is not used (null). The owner always controls; an app
// has no mode, so a guest app permit that names one is not used.
export function offerMode(
  guest: boolean,
  mode: ConnectionCreateResponse['mode'],
  kind: 'terminal' | 'app' = 'terminal',
): { mode: 'view' } | Record<string, never> | null {
  if (!guest) return {};
  if (kind === 'app') return mode === undefined ? {} : null;
  if (mode === 'control') return {};
  if (mode === 'view') return { mode: 'view' };
  return null;
}

const isCells = (n: unknown): n is number =>
  Number.isInteger(n) && (n as number) >= 2 && (n as number) <= 1000;

export type ConnectionApi = Pick<Api, 'createConnection' | 'machines' | 'sharedPresence'> & {
  // Whether the key the connection was made with is no longer the one this page signs with.
  superseded?(cid: string): Promise<boolean>;
};

export interface ConnectionDeps {
  cpOrigin: string;
  build: string;
  userId: string;
  machineId: string;
  engineVersion?: string;
  resource: InventoryItem;
  api: ConnectionApi;
  signaling: Signaling;
  host: FrameHostLike;
  limiter: ReconnectLimiter;
  transport?: Transport;
  copy?: ProgramCopy;
  // The user's own terminal in a pane: its last screen, kept for a page loaded again.
  screen?: TerminalScreen;
  guest?: { shareId: string };
  // Whether this device chose the new terminal renderer, read as each frame starts.
  rows?: () => boolean;
  path?: string;
  // The first page's fragment, only with path.
  hash?: string;
  // Under which the app's frame keeps its page, in its own origin (app-pages.ts).
  pageKey?: string;
  // The frame is asked whether it still runs, and loaded again when it is silent. For a pane of
  // the dashboard: a resource's own tab has no words for it.
  liveness?: true;
  // First connections, and the reconnects a person asks for, take their turn in it; without one
  // they start at once.
  queue?: StartQueue;
  // The machine's list of agent sessions is what is connected to, and resource only lends the frame
  // its origin. It takes no turn in the queue, for its permits are counted apart from a pane's; its
  // frame waits here to load.
  list?: { load: () => Turn };
  // Which key the machine is held to, and what it is shown. Without it the page knows nothing of Lock.
  lock?: ConnectionLock;
  shown?: () => boolean;
  // Asked before a connection that died is made again without anyone asking. False: it is not,
  // and the pane is the asked one's to put away.
  revive?: () => boolean;
}

// Fixed words, never the engine's.
export const VIEW_TEXT = {
  refused: "This terminal can't be viewed yet.",
  refusedWhy: 'Its machine needs a newer Lem Engine.',
  ended: 'The view ended.',
} as const;

export const GUEST_TEXT = {
  gone: 'This terminal is no longer shared with you.',
  ended: 'Your access to this terminal ended.',
  reauth: 'Sign in again to type in this terminal.',
  limit: 'This terminal has as many people connected as its owner allows. Try again later.',
  perPerson: 'You already have this terminal open in two places.',
  mode: 'Lem did not say how to open this terminal.',
} as const;

type GuestWords = Record<keyof typeof GUEST_TEXT, string>;

// not_found is uniform (no longer shared, an old engine session, app sharing off): hence "may".
export const GUEST_APP_TEXT: GuestWords = {
  gone: "You can't open this app right now. It may no longer be shared with you.",
  ended: 'Your access to this app ended.',
  reauth: 'Sign in again to use this app.',
  limit: 'This app has as many people connected as its owner allows. Try again later.',
  perPerson: 'You already have this app open in two places.',
  mode: "Lem couldn't open this app.",
};

export const guestText = (kind: 'terminal' | 'app'): GuestWords =>
  kind === 'app' ? GUEST_APP_TEXT : GUEST_TEXT;

interface Attempt {
  cid: string;
  resp: ConnectionCreateResponse;
  // What the frame gathers on: fewer than resp's once UDP is known to work.
  servers: IceServer[];
  asked: Promise<void>;
  fpB: Uint8Array;
  offerSent: boolean;
  answered: boolean;
  iceIn: number;
  iceOut: number;
  queued: string[];
  // The frame's candidates while its answer still waits for what goes with it.
  held: string[] | null;
  off: () => void;
  retry: boolean;
  transport: Transport;
  fallback: ReturnType<typeof setTimeout> | null;
  opened: boolean;
  established: boolean;
  view: boolean;
  viewEnd: 'refused' | 'ended' | null;
  paths: { reflexive: number; localDone: boolean; remoteDone: boolean };
  fpH: Uint8Array | null;
  restart: Restart | null;
  /** Of the last RESTARTS_WINDOW_MS, but for those that completed. */
  restarts: number[];
  restartAt: number;
  noRestart: boolean;
  givenUp: boolean;
}

// A connection that is gone while this page has another coming: Connecting until end is due.
interface Held {
  end: Partial<ConnSnapshot>;
  timer: ReturnType<typeof setTimeout> | null;
  // Said in place of Connecting; the page goes on trying behind it.
  told: 'end' | 'offline' | null;
}

interface Restart {
  phase: 'asking' | 'restarting';
  soft: boolean;
  timer: ReturnType<typeof setTimeout>;
  servers: IceServer[];
  offerSent: boolean;
  answered: boolean;
}

export const NO_PATH = 'No network path to this machine.';
export const DEVICE_OFFLINE = 'This device is offline: it connects once the device is back.';
const FAILED: Partial<ConnSnapshot> = {
  status: 'failed',
  path: null,
  reconnecting: undefined,
  detail: 'The connection failed.',
};

export function candidateType(candidate: string): string {
  return / typ ([a-z]+)(?: |$)/.exec(candidate)?.[1] ?? '';
}

function sawCandidate(a: Attempt, side: 'local' | 'remote', candidate: string): void {
  if (candidate === '') {
    if (side === 'local') a.paths.localDone = true;
    else a.paths.remoteDone = true;
    return;
  }
  const t = candidateType(candidate);
  if (t === 'srflx' || t === 'relay') a.paths.reflexive++;
}

// How long an offer that came first waits for the answer over UDP before the frame gets every server:
// the Resolution Delay of RFC 8305, which prefers one path over another in the same way.
const UDP_GRACE_MS = 50;

// Asked while the host makes its offer, so that the wait is mostly over when that comes.
async function askUdp(a: Attempt): Promise<void> {
  const tiers = a.transport === 'auto' ? relayTiers(a.servers) : null;
  if (tiers !== null && (await udpAnswers(RTCPeerConnection, a.servers))) a.servers = tiers[0];
}

function noPath(a: Attempt): boolean {
  return a.offerSent && a.answered && a.paths.localDone && a.paths.remoteDone && a.paths.reflexive === 0;
}

// coturn counts a closed allocation off about a second after its zero-lifetime Refresh, so a
// relay-only reconnect right after a CP restart can be refused (486) by the old allocations.
export const RELAY_RETRY_MS = 2_000;

// The host takes a relayed path once a direct one had its chance: this is far longer, for a slow network.
export const AUTO_FALLBACK_MS = 10_000;

export const RELAY_NOTE = {
  exhausted: 'Direct only: relay allowance for your machines used up.',
  sharedExhausted: 'Direct only: relay allowance for what is shared with you used up.',
  unavailable: 'Direct only: the relay is unavailable right now.',
} as const;

export function exhaustedNote(guest: boolean): string {
  return guest ? RELAY_NOTE.sharedExhausted : RELAY_NOTE.exhausted;
}

function relayNote(a: Attempt, guest: boolean): string {
  if (a.resp.relay === undefined) return '';
  return a.resp.relay === 'exhausted' ? exhaustedNote(guest) : RELAY_NOTE.unavailable;
}

export class ResourceConnection {
  private readonly d: ConnectionDeps;
  // What the permit is for.
  private readonly id: string;
  private snap: ConnSnapshot;
  private readonly listeners = new Set<() => void>();
  private ready = false;
  private reloaded = false;
  private readyWaiter: ((build: string) => void) | null = null;
  private giveUpLoad: (() => void) | null = null;
  private fpWaiter: ((fp: string) => void) | null = null;
  private prepared: Promise<string> | null = null;
  private initPosted = false;
  private path: string | undefined;
  private hash: string | undefined;
  private attempt: Attempt | null = null;
  private generation = 0;
  private closed = false;
  private lost: {
    // looked: begun on the machine list alone, which says nothing of a connection that is up.
    // unloaded: the frame did not load, so there is no connection whose lease could end.
    why: 'looked' | 'unloaded' | null;
    deadline: ReturnType<typeof setTimeout> | undefined;
    wait: number;
    timer: ReturnType<typeof setTimeout> | null;
    busy: boolean;
  } | null = null;
  private signalingOpen = true;
  private opens = 0;
  private relayed = false;
  private abandoned: string | null = null;
  private firstSign: number | null = null;
  private hintAt = 0;
  private hintTimer: ReturnType<typeof setTimeout> | null = null;
  private held: Held | null = null;
  private backAt = -Infinity;
  private readonly liveness: Liveness;
  private pongs = 0;
  // The frame has no document that took an init: it never loaded, or it was taken down (Stopped).
  // Only loading it again leads anywhere.
  private noFrame = false;
  private place: Turn | null = null;
  // How often this pane's frame made no certificate, since it last connected or a person asked.
  private uncertified = 0;
  // What the reconnect limit and the start queue count this pane's resource under.
  private readonly key: string;
  private freeTimer: ReturnType<typeof setTimeout> | null = null;
  private turn: Turn | null = null;
  private limitedSince: number | null = null;
  private waitTimer: ReturnType<typeof setTimeout> | null = null;
  // How long this pane has waited on the relay credential limit since it last connected.
  private mintWaited = 0;
  // The queue was charged for the permit request about to be made.
  private charged = false;
  // Lock refused, or the machine did for it, since the last connection that opened: once more is worth it,
  // and no more than once.
  private lockTried = false;
  // A refusal is the control plane's word: without an end to them it could have this pane reconnect for ever.
  private readonly refusals = new ReconnectLimiter(Date.now, LOCK_REFUSALS);
  private offLock: (() => void) | null = null;
  // This frame has shown the resource.
  private drew = false;
  // This frame was given a screen from before the page was loaded, and has not connected yet.
  private restored = false;
  // Its last screen could not be kept as this frame was loaded.
  private unkept = false;
  private readonly offEvents: () => void;

  constructor(d: ConnectionDeps) {
    this.d = d;
    this.id = d.list === undefined ? d.resource.ref.id : d.machineId;
    this.key = resourceKey(d.machineId, this.id);
    this.path = d.path;
    this.hash = d.path === undefined ? undefined : d.hash;
    this.snap = {
      status: 'loading',
      path: null,
      transport: d.transport ?? 'auto',
      reconnectsLeft: d.limiter.left(this.key),
      detail: '',
    };
    d.host.onMessage = (m) => this.onFrame(m);
    d.host.onLoad = () => this.onLoad();
    this.liveness = new Liveness({
      ping: () => this.d.host.post({ v: 1, t: 'ping' }),
      quiet: (on) => this.set({ unresponsive: on ? true : undefined }),
      // A terminal's frame is the dashboard's own code: silent, it is broken. An app's page is
      // someone's program and may only be held (a dialog left open, a long task), so it is never
      // reloaded under its user: the header says Not responding until it answers.
      ...(d.resource.ref.kind === 'terminal' ? { dead: () => this.frameDied() } : {}),
    });
    const offOpen = d.signaling.onOpen(() => this.onSignalingOpen());
    const offClose = d.signaling.onClose((code, reopens) => this.onSignalingClose(code, reopens));
    // Hidden tabs' timers are throttled (Chrome: once a minute after five minutes): check at once
    // when shown.
    const onVisible = () => {
      this.set({});
      if (document.visibilityState === 'visible') this.back();
    };
    document.addEventListener('visibilitychange', onVisible);
    const onOffline = () => {
      this.sawSign();
      if (this.held?.told === null) this.hold(this.held.end);
    };
    const onOnline = () => this.onOnline();
    const win = typeof window === 'undefined' ? null : window;
    win?.addEventListener('offline', onOffline);
    win?.addEventListener('online', onOnline);
    const offLimit = d.limiter.onChange((key) => {
      if (key === this.key && this.snap.reconnectsLeft !== d.limiter.left(key)) this.set({});
    });
    const offCopy =
      d.copy !== undefined && d.resource.ref.kind === 'terminal'
        ? d.copy.onDecision((m) => {
            if ((m === null || m === d.machineId) && this.initPosted && !this.closed) this.postCopy();
          })
        : () => {};
    const offShut = d.lock?.shut?.(() => this.shut());
    const offScreen = d.screen?.watch(() => this.screenOff());
    this.offEvents = () => {
      offShut?.();
      offScreen?.();
      offOpen();
      offClose();
      offLimit();
      offCopy();
      d.copy?.forget(this);
      document.removeEventListener('visibilitychange', onVisible);
      win?.removeEventListener('offline', onOffline);
      win?.removeEventListener('online', onOnline);
    };
  }

  get snapshot(): ConnSnapshot {
    return this.snap;
  }

  get machineId(): string {
    return this.d.machineId;
  }

  // False: this pane's dead connection is not made again by itself. Whoever was asked has put the
  // pane away; if not, it says only that its connection ended.
  private again(): boolean {
    if (this.d.revive?.() ?? true) return true;
    if (!this.closed) {
      this.endAttempt('error');
      this.set({ status: 'closed', path: null, detail: 'The connection ended.' });
    }
    return false;
  }

  focusFrame(): void {
    this.d.host.focus?.();
  }

  private postCopy(): void {
    if (this.d.copy === undefined) return;
    const off = this.d.copy.off(this.d.machineId);
    const paused = this.d.copy.paused(this.d.machineId);
    this.d.host.post({
      v: 1,
      t: 'copy',
      allow: this.d.copy.allowed(this.d.machineId),
      ...(off ? { off } : {}),
      ...(paused ? { paused } : {}),
    });
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(p: Partial<ConnSnapshot>): void {
    const next = { ...this.snap, ...p, reconnectsLeft: this.d.limiter.left(this.key) };
    // Pings go only to a frame whose connection is open, and only while the page is shown: a hidden
    // page's timers are slowed and its frames may be frozen, so silence there says nothing. Being
    // shown again starts from none missed.
    const watched =
      this.d.liveness === true &&
      !this.closed &&
      next.status === 'open' &&
      document.visibilityState === 'visible';
    if (!watched) delete next.unresponsive;
    // The document that kept it is gone.
    if (!this.initPosted) delete next.kept;
    this.snap = next;
    if (watched) this.liveness.start();
    else this.liveness.stop();
    for (const fn of this.listeners) fn();
    // Once the step under way is over: some of them connect again at once.
    if (this.restored && STOPPED.has(next.status))
      queueMicrotask(() => {
        if (this.restored && STOPPED.has(this.snap.status)) this.emptyFrame();
      });
  }

  // Two pings in a row unanswered: the frame's document is gone or stuck. It is loaded again in a
  // new element and connects anew, as a click on Reload would, counted against the same limit, so
  // a frame that goes silent on purpose gets no more reloads than a user gets reconnects.
  private frameDied(): void {
    if (this.closed || this.snap.status !== 'open') return;
    if (this.d.limiter.left(this.key) > 0) {
      void this.reloadFrame('lem');
      return;
    }
    this.endAttempt('error');
    // Stopped is to be true of the frame too: whatever was stuck in it stops running.
    this.generation++;
    this.initPosted = false;
    this.ready = false;
    this.noFrame = true;
    this.d.host.blank();
    this.set({ status: 'stopped', path: null, detail: STOPPED_TEXT, restarted: undefined });
    this.tellWhenFree();
  }

  // The limiter says nothing when a reconnect comes free: the snapshot is read again then, so
  // Reload can be pressed. A timer may fire a moment before the limiter's own clock agrees; then
  // it is set again.
  private tellWhenFree(): void {
    this.freeTimer = setTimeout(
      () => {
        this.freeTimer = null;
        if (this.closed || this.snap.status !== 'stopped') return;
        if (this.d.limiter.left(this.key) > 0) this.set({});
        else this.tellWhenFree();
      },
      Math.max(this.d.limiter.freeIn(this.key), FREE_AGAIN_MS),
    );
  }

  private get words(): Record<keyof typeof GUEST_TEXT, string> {
    return guestText(this.d.resource.ref.kind);
  }

  private initMessage(): FrameInit {
    const r = this.d.resource;
    if (r.ref.kind === 'app' && 'upstream' in r) {
      // The first init's alone: a frame loaded again opens the page it was on.
      const path = this.path;
      const hash = this.hash;
      this.path = undefined;
      this.hash = undefined;
      return {
        v: 1,
        t: 'init',
        kind: 'app',
        user_id: this.d.userId,
        machine_id: this.d.machineId,
        resource_id: r.ref.id,
        upstream: { port: r.upstream.port, family: r.upstream.family },
        ...(path === undefined ? {} : { path }),
        ...(path === undefined || hash === undefined ? {} : { hash }),
        ...(this.d.pageKey === undefined ? {} : { page_key: this.d.pageKey }),
      };
    }
    const scroll = touchScrollByVersion(this.d.engineVersion);
    return {
      v: 1,
      t: 'init',
      kind: 'terminal',
      user_id: this.d.userId,
      machine_id: this.d.machineId,
      resource_id: r.ref.id,
      ...(scroll === null ? {} : { scroll }),
      ...(this.d.copy === undefined ? {} : { copy: this.d.copy.allowed(this.d.machineId) }),
      ...(this.d.copy?.off(this.d.machineId) === true || this.d.guest !== undefined
        ? { copy_off: true }
        : {}),
      ...(this.d.rows?.() === true ? { rows: true } : {}),
      // This browser's, for a guest too: a shared terminal is drawn in the viewer's own look.
      look: currentLook(),
    };
  }

  async start(parent: HTMLElement): Promise<void> {
    // Its round trips pass while the frame loads. One that fails says nothing here: the send opens another.
    this.d.signaling.ready().catch(() => {});
    this.d.host.mount(parent);
    const screen = this.d.screen?.open();
    let build: string | null;
    try {
      build = await this.load(() => this.d.host.load());
      if (build !== null && build !== this.d.build && !this.reloaded) {
        this.reloaded = true;
        this.ready = false;
        build = await this.load(() => this.d.host.reload());
      }
    } catch (e) {
      if (this.closed) return;
      this.notLoaded(e);
      return;
    }
    if (this.closed || build === null) return;
    if (build !== this.d.build) {
      this.set({ status: 'stale', detail: 'The resource runtime is out of date. Reload the page.' });
      return;
    }
    this.d.host.post(this.initMessage());
    this.initPosted = true;
    void this.giveScreen(screen);
    // init carries the mode; the pause must follow it before any stream opens.
    if (this.d.copy?.paused(this.d.machineId) === true && this.d.resource.ref.kind === 'terminal')
      this.postCopy();
    await this.connect(false);
  }

  private async giveScreen(opened: Promise<FrameScreen | null> | undefined): Promise<void> {
    const screen = await opened;
    if (this.closed || !this.initPosted) return;
    this.unkept = screen === null || this.d.screen?.lets() === false;
    if (screen == null || this.unkept) return;
    const { key, saved } = screen;
    const late = this.drew || STOPPED.has(this.snap.status);
    this.restored = saved !== undefined && !late;
    this.d.host.post({ v: 1, t: 'screen', key, ...(saved === undefined || late ? {} : { saved }) });
  }

  // Asked as what lets it changes: one that is up is not left there until the machine answers.
  private screenOff(): void {
    if ((!this.restored && this.snap.kept !== true) || !this.initPosted || this.d.screen?.lets() !== false)
      return;
    this.restored = false;
    this.unkept = true;
    this.d.host.post({ v: 1, t: 'screen_off' });
  }

  // One prepare at a time: the frame reports only its latest certificate's fp, unlabelled, so an
  // overlapping prepare would get an fp for a certificate the frame no longer holds. A connect
  // while
  // one is in flight takes that prepare's fp.
  private prepare(): Promise<string> {
    if (this.prepared !== null) return this.prepared;
    const p = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fpWaiter = null;
        this.prepared = null;
        reject(new NoCertificate('the frame made no certificate'));
      }, FP_TIMEOUT_MS);
      this.fpWaiter = (v) => {
        clearTimeout(timer);
        this.fpWaiter = null;
        this.prepared = null;
        resolve(v);
      };
      this.d.host.post({ v: 1, t: 'prepare' });
    });
    this.prepared = p;
    return p;
  }

  // The build of the frame once it is ready; null when it is not to load: closed, or signed out.
  private async load(begin: () => void): Promise<string | null> {
    const place = this.d.list?.load() ?? this.d.queue?.load(this.d.shown ?? (() => true));
    if (place !== undefined) {
      this.place = place;
      const gen = this.generation;
      const ok = await place.granted;
      if (gen !== this.generation) {
        place.leave();
        return null;
      }
      if (!ok || this.closed) {
        if (!this.closed) this.signedOut();
        return null;
      }
    }
    try {
      const ready = this.waitReady();
      begin();
      return await ready;
    } finally {
      place?.leave();
    }
  }

  // A load that took all its time is said at once; one given up sooner has the time of a lost connection.
  private notLoaded(e: unknown): void {
    this.noFrame = true;
    if (this.lost !== null) return;
    const end = { ...FAILED, detail: e instanceof Error ? e.message : 'The frame did not load.' };
    if (this.d.list === undefined && e instanceof GivenUp) this.hold(end);
    else {
      this.set(end);
      // Whoever asked for the list says when it is asked for again.
      if (this.d.list !== undefined) return;
      this.held = { end, timer: null, told: 'end' };
    }
    this.startWaiting('', 'unloaded');
    this.recheckLater();
  }

  private waitReady(): Promise<string> {
    return new Promise((resolve, reject) => {
      const end = () => {
        clearTimeout(timer);
        this.readyWaiter = null;
        this.giveUpLoad = null;
      };
      const timer = setTimeout(() => {
        end();
        reject(new Error('the frame did not load'));
      }, READY_TIMEOUT_MS);
      this.giveUpLoad = () => {
        end();
        reject(new GivenUp('the frame did not load'));
      };
      this.readyWaiter = (b) => {
        end();
        resolve(b);
      };
    });
  }

  // A frame says it is ready before its document has loaded, or as it has: one that does not holds the
  // browser's error page. WebKit loads none, and waits READY_TIMEOUT_MS.
  private onLoad(): void {
    const giveUp = this.giveUpLoad;
    if (giveUp === null) return;
    setTimeout(() => {
      if (this.giveUpLoad === giveUp) giveUp();
    }, READY_AFTER_LOAD_MS);
  }

  async reconnect(transport?: Transport): Promise<void> {
    if (transport) this.set({ transport });
    if (this.snap.restarted === true) this.set({ restarted: undefined });
    // No frame to connect: a connect would be dropped, and the button would do nothing.
    if (this.noFrame) return this.reloadFrame();
    this.relayed = false;
    this.limitedSince = null;
    this.mintWaited = 0;
    this.uncertified = 0;
    await this.connect(true, false, false, true);
  }

  private leaveQueue(): void {
    const t = this.turn;
    this.turn = null;
    t?.leave();
    if (this.snap.wait !== undefined) this.set({ wait: undefined });
  }

  // False when this connect is not to go on: replaced or closed while it waited, or signed out.
  private async takeTurn(gen: number): Promise<boolean> {
    const q = this.d.queue;
    if (q === undefined) return true;
    const t = q.enter(this.key, this.d.shown ?? (() => true), (wait) => {
      if (gen === this.generation && !this.closed) this.set({ wait });
    });
    this.turn = t;
    const ok = await t.granted;
    if (this.turn !== t || gen !== this.generation || this.closed) return false;
    this.turn = null;
    if (!ok) {
      this.signedOut();
      return false;
    }
    if (this.snap.wait !== undefined) this.set({ wait: undefined });
    return true;
  }

  // The queue ends only with the sign-in.
  private signedOut(): void {
    this.set({ status: 'closed', path: null, detail: 'Signed out.', wait: undefined });
  }

  // `turn`: the permit request waits its turn in the start queue. Every first connection does,
  // and a reconnect that a person asked for; one the dashboard makes by itself does not.
  private async connect(
    isReconnect: boolean,
    recovery = false,
    retry = false,
    turn = !isReconnect,
  ): Promise<void> {
    // Before init the frame drops a prepare: start() connects then.
    if (this.closed || !this.initPosted) return;
    this.leaveQueue();
    this.stopWaitTimer();
    this.dropLockWait();
    const charged = this.charged;
    this.charged = false;
    if (isReconnect && !retry && !this.d.limiter.take(this.key)) {
      this.set({ status: 'limited', detail: 'Too many reconnects; try again in a few minutes.' });
      return;
    }
    // An attempt replaced before it connected is named in the next permit request (replaces), so
    // the CP
    // stops counting it; its host would hold it until its handshake timed out.
    const prev = this.attempt;
    if (prev !== null && !prev.established) this.abandoned = prev.cid;
    this.endAttempt('user', recovery);
    const gen = ++this.generation;
    const fallingBack = this.relayed && this.snap.transport === 'auto';
    this.firstSign = null;
    const trying = {
      status: 'connecting',
      path: null,
      detail: fallingBack ? 'No direct path; trying the relay.' : '',
    } as const;
    // What was told stays until there is a permit, or it would come and go with every try.
    const told = recovery && this.held?.told != null;
    this.set({
      ...(told ? {} : trying),
      needsRelay: fallingBack || this.snap.transport === 'relay' ? true : undefined,
      reauth: undefined,
      viewSize: undefined,
      viewEnd: undefined,
      revoked: undefined,
      reconnecting: undefined,
      lock: undefined,
      refused: undefined,
    });
    if (recovery && this.held === null) this.hold(FAILED);
    // Set while the connection create is in flight: only its refusal can make the pane wait.
    let asked = false;
    try {
      if (this.d.lock?.before !== undefined) {
        await this.d.lock.before();
        if (gen !== this.generation || this.closed) return;
      }
      // Before the certificate, so the permit request follows its turn at once.
      if (turn && !(await this.takeTurn(gen))) return;
      const fp = await this.prepare();
      if (gen !== this.generation || this.closed) return;
      const transport: Transport = fallingBack ? 'relay' : this.snap.transport;
      const replaces = this.abandoned ?? undefined;
      // Taken by this request, whatever its answer: the CP decided it first.
      this.abandoned = null;
      asked = true;
      const resp = await this.d.api.createConnection({
        user_id: this.d.userId,
        machine_id: this.d.machineId,
        ...(this.d.list === undefined ? { resource: this.id } : { sessions: true as const }),
        fp_b: fp,
        transport,
        ...(this.d.guest === undefined ? {} : { share_id: this.d.guest.shareId }),
        ...(replaces === undefined ? {} : { replaces }),
      });
      asked = false;
      if (gen !== this.generation || this.closed) return;
      if (this.d.lock !== undefined) {
        // Every offer of this attempt is held to the key that passes here.
        try {
          await this.d.lock.check(resp.host_key);
        } catch (e) {
          if (gen === this.generation) this.abandoned = resp.cid;
          throw e;
        }
        if (gen !== this.generation || this.closed) {
          this.abandoned ??= resp.cid;
          return;
        }
      }
      this.limitedSince = null;
      this.mintWaited = 0;
      const mode = offerMode(this.d.guest !== undefined, resp.mode, this.d.resource.ref.kind);
      if (mode === null) {
        // Not opened: a guest permit that does not say its mode.
        if (recovery) this.stopWaiting();
        this.set({ status: 'failed', path: null, detail: this.words.mode });
        return;
      }
      this.set({ view: 'mode' in mode ? true : undefined });
      if (recovery) {
        this.stopWaiting();
        this.letGo();
        this.set(trying);
      }
      const a: Attempt = {
        cid: resp.cid,
        resp,
        servers: resp.ice_servers,
        asked: Promise.resolve(),
        fpB: decodeBase64Url(fp),
        offerSent: false,
        answered: false,
        iceIn: 0,
        iceOut: 0,
        queued: [],
        held: null,
        off: () => {},
        retry: isReconnect && !retry && transport === 'relay',
        transport,
        fallback: null,
        opened: false,
        established: false,
        view: 'mode' in mode,
        viewEnd: null,
        paths: { reflexive: 0, localDone: false, remoteDone: false },
        fpH: null,
        restart: null,
        restarts: [],
        restartAt: 0,
        noRestart: false,
        givenUp: false,
      };
      this.attempt = a;
      // Chromium refuses a new RTCPeerConnection while some 500 closed ones wait to be collected.
      a.asked = askUdp(a).catch(() => {});
      const note = relayNote(a, this.d.guest !== undefined);
      if (note !== '') this.set({ detail: note });
      a.off = this.d.signaling.onCid(resp.cid, (m) => void this.onSignal(a, m));
      await this.d.signaling.send({ type: 'connection.open', cid: resp.cid });
    } catch (e) {
      if (gen !== this.generation) return;
      // Not a frame that has shown the resource: what an app's page holds would be lost.
      if (e instanceof NoCertificate && !this.drew && this.uncertified < CERT_RETRIES) {
        this.uncertified++;
        if (turn) this.d.queue?.unused(this.key);
        void this.reloadFrame('uncertified');
        return;
      }
      if (e instanceof LockStop) {
        if (isReconnect && !retry) this.d.limiter.refund(this.key);
        this.stopForLock(e.what);
        return;
      }
      if (e instanceof ProblemError && e.problem.code === 'user_mismatch') {
        // The API has already ended the page's sign-in: nothing is tried again.
        this.endForeign();
        return;
      }
      // Whoever asked for the list says when it is asked for again.
      if (this.d.list !== undefined && asked && e instanceof ProblemError) {
        const { problem, retryAfter } = e;
        this.stopWaiting();
        this.set({
          status: 'failed',
          path: null,
          detail: e.message,
          refused: { code: problem.code, retryAfter },
        });
        return;
      }
      // Charged for a request that issued no permit: given back.
      if (charged && e instanceof ProblemError && e.problem.code === 'rate_limited') this.d.queue?.uncharge();
      const mint = asked && e instanceof ProblemError && e.problem.code === 'rate_limited';
      const wait = mint ? e.retryAfter : null;
      if (wait !== null && wait > 0) {
        // No permit was issued: nothing taken for it is spent.
        if (turn) this.d.queue?.refund(this.key);
        if (isReconnect && !retry) this.d.limiter.refund(this.key);
        this.stopWaiting();
        this.letGo();
        this.limitedSince = null;
        const ms = wait * 1000 * (1 + 0.2 * Math.random());
        if (this.mintWaited + ms > MINT_WAIT_MAX_MS) {
          this.mintWaited = 0;
          this.set({ status: 'failed', path: null, detail: LIMITED_TEXT });
          return;
        }
        this.mintWaited += ms;
        this.set({ status: 'connecting', path: null, detail: MINT_WAIT_TEXT });
        this.waitTimer = setTimeout(() => {
          this.waitTimer = null;
          if (gen === this.generation && !this.closed) void this.connect(isReconnect, false, retry, turn);
        }, ms);
        return;
      }
      if (
        turn &&
        this.d.queue !== undefined &&
        e instanceof ProblemError &&
        e.problem.code === 'rate_limited'
      ) {
        // No permit was issued: the start is handed back and the pane waits its turn again.
        this.d.queue.refund(this.key);
        if (isReconnect) this.d.limiter.refund(this.key);
        const now = performance.now();
        this.limitedSince ??= now;
        if (now - this.limitedSince >= LIMITED_MAX_MS) {
          this.limitedSince = null;
          this.set({ status: 'failed', path: null, detail: LIMITED_TEXT });
          return;
        }
        await this.connect(isReconnect, false, false, true);
        return;
      }
      if (retry && this.lost === null && e instanceof ProblemError && WAIT_AGAIN.has(e.problem.code)) {
        this.startWaiting('Waiting to reconnect.');
        this.recheckLater();
        return;
      }
      const l = this.lost;
      // fetch's own failure is a TypeError: the network is not back yet.
      const later =
        e instanceof ProblemError ? WAIT_AGAIN.has(e.problem.code) : asked && e instanceof TypeError;
      if (recovery && l !== null && later) {
        // A burst of reconnects after a restart, or an engine not yet routable: not spent.
        this.d.limiter.refund(this.key);
        l.busy = false;
        if (this.held?.told == null)
          this.set({ status: 'connecting', path: null, detail: 'Waiting to reconnect.' });
        this.recheckLater();
        return;
      }
      if (this.d.list === undefined && asked && e instanceof TypeError && !navigator.onLine) {
        if (isReconnect && !retry) this.d.limiter.refund(this.key);
        this.startWaiting('');
        this.recheckLater();
        return;
      }
      this.stopWaiting();
      this.letGo();
      if (this.d.guest !== undefined && e instanceof ProblemError) {
        const code = e.problem.code;
        if (code === 'not_found') {
          this.emptyFrame();
          this.set({ status: 'closed', path: null, detail: this.words.gone });
          return;
        }
        if (code === 'reauth_required') {
          this.set({ status: 'failed', path: null, detail: this.words.reauth, reauth: true });
          return;
        }
        if (code === 'limit_reached') {
          const mine = e.problem.limit === 'guest_connections_per_person';
          this.set({ status: 'failed', path: null, detail: mine ? this.words.perPerson : this.words.limit });
          return;
        }
      }
      if (e instanceof ProblemError && e.problem.code === 'relay_exhausted') {
        this.set({ status: 'failed', detail: exhaustedNote(this.d.guest !== undefined) });
        return;
      }
      this.set({ status: 'failed', detail: e instanceof Error ? e.message : 'Connection failed.' });
    }
  }

  private async onSignal(a: Attempt, m: CidMessage): Promise<void> {
    if (a !== this.attempt) return;
    if (a.restart !== null && (await this.onRestartSignal(a, a.restart, m))) return;
    switch (m.type) {
      case 'connection.disconnected':
        if (!a.established) return;
        // The path that the restart in flight found is lost again: another trouble, and another restart.
        if (a.restart?.answered === true) this.firstSign = null;
        this.sawSign();
        this.tryRestart(a, false, a.restart?.answered === true);
        return;
      case 'connection.restarting':
        return;
      case 'connection.offer': {
        if (a.offerSent) return;
        try {
          // Before the frame sees the offer, so before setRemoteDescription.
          await verifyOffer({
            cpOrigin: this.d.cpOrigin,
            cid: a.cid,
            machineId: this.d.machineId,
            keyVersion: a.resp.host_key.key_version,
            permit: a.resp.permit,
            hostKey: a.resp.host_key.pub,
            proof: m.hp,
            offerSdp: m.sdp,
          });
        } catch (e) {
          if (!(e instanceof ProtocolError)) throw e;
          if (a !== this.attempt) return;
          void this.d.signaling.send({
            type: 'connection.client_error',
            cid: a.cid,
            code: 'host_identity_check_failed',
          });
          this.endAttempt('error');
          this.set({ status: 'identity_failed', detail: 'Host identity check failed.' });
          return;
        }
        await Promise.race([a.asked, new Promise((r) => setTimeout(r, UDP_GRACE_MS))]);
        if (a !== this.attempt) return;
        a.offerSent = true;
        // Every restart offer must carry this fp_H.
        a.fpH = parseSdpFingerprint(m.sdp);
        this.d.host.post({
          v: 1,
          t: 'offer',
          cid: a.cid,
          sdp: m.sdp,
          ice_servers: a.servers,
          transport: a.transport,
          ...offerMode(this.d.guest !== undefined, a.resp.mode, this.d.resource.ref.kind),
        });
        for (const c of a.queued) this.d.host.post({ v: 1, t: 'ice', cid: a.cid, candidate: c });
        a.queued = [];
        return;
      }
      case 'connection.ice':
        if (++a.iceIn > MAX_ICE) return;
        sawCandidate(a, 'remote', m.candidate);
        if (a.offerSent) this.d.host.post({ v: 1, t: 'ice', cid: a.cid, candidate: m.candidate });
        else a.queued.push(m.candidate);
        return;
      case 'connection.error': {
        this.endAttempt('error');
        if (m.lock !== undefined && this.d.lock !== undefined && !this.closed) {
          await this.refusedForLock(m.lock);
          return;
        }
        if (this.d.api.superseded !== undefined && a.viewEnd === null) {
          const gen = this.generation;
          const again = await this.d.api.superseded(a.cid).catch(() => false);
          if (gen !== this.generation || this.closed) return;
          if (again) {
            if (this.again()) await this.connect(true, false, true);
            return;
          }
        }
        if (a.retry && !this.closed && a.viewEnd === null) {
          this.set({ status: 'connecting', path: null, detail: 'Trying again.' });
          const gen = this.generation;
          setTimeout(() => {
            if (gen === this.generation && !this.closed) void this.connect(true, false, true);
          }, RELAY_RETRY_MS);
          return;
        }
        this.set({ status: 'failed', detail: noPath(a) ? NO_PATH : 'The machine refused the connection.' });
        return;
      }
      case 'connection.established':
        a.established = true;
        this.letIn(a);
        this.firstSign = null;
        if (a.opened) this.stopFallback(a);
        return;
      case 'connection.closed': {
        const revoked = m.reason === 'revoked';
        this.endAttempt(revoked ? 'revoked' : 'host');
        if (a.viewEnd !== null) {
          if (revoked && this.d.guest !== undefined) {
            this.emptyFrame();
            this.set({ revoked: true });
          }
          return;
        }
        if (revoked && this.d.guest !== undefined) {
          this.endRevoked(a);
          return;
        }
        if (m.lock !== undefined && this.d.lock !== undefined && !this.closed) {
          await this.refusedForLock(m.lock);
          return;
        }
        this.set({
          status: 'closed',
          path: null,
          detail: revoked
            ? this.d.guest !== undefined
              ? this.words.ended
              : 'Access was revoked.'
            : 'The connection ended.',
          ...(revoked ? { revoked: true } : {}),
        });
        if (!revoked && this.again()) await this.connect(true);
        return;
      }
    }
  }

  private async refusedForLock(code: LockCode): Promise<void> {
    if (!this.refusals.take(this.key)) return this.stopForLock('refused');
    const gen = this.generation;
    this.set({ status: 'connecting', path: null, detail: 'Asking the machine again.' });
    try {
      await this.d.lock?.refused(code);
      if (gen !== this.generation || this.closed) return;
      if (this.lockTried) throw new LockStop('refused');
    } catch (e) {
      if (gen !== this.generation || this.closed) return;
      if (e instanceof LockStop) this.stopForLock(e.what);
      else this.set({ status: 'failed', path: null, detail: STOP_TEXT.refused });
      return;
    }
    this.lockTried = true;
    if (this.again()) await this.connect(true, false, true);
  }

  // The machine ends a connection with its pass. A person's word ends it here, and no machine hears that.
  private shut(): void {
    const loading = !this.initPosted && !this.noFrame;
    // A frame still loading shows nothing yet, and asks before it connects.
    if (this.closed || loading || this.snap.lock !== undefined) return;
    this.leaveQueue();
    this.stopForLock('unlock');
  }

  // Nothing of the resource stays in reach behind the pane's words: a frame that has shown it is emptied.
  private emptyFrame(): void {
    if (!this.drew && !this.restored) return;
    this.drew = false;
    this.restored = false;
    this.initPosted = false;
    this.ready = false;
    this.noFrame = true;
    this.fpWaiter?.('');
    this.d.host.blank();
  }

  private stopForLock(what: Stop): void {
    this.endAttempt('error');
    this.generation++;
    this.emptyFrame();
    this.set({ status: 'failed', path: null, detail: STOP_TEXT[what], lock: what });
    this.dropLockWait();
    this.offLock =
      this.d.lock?.changed?.(what, () => {
        this.dropLockWait();
        if (this.closed || this.snap.lock === undefined) return;
        this.lockTried = false;
        // By a person's touch or word, so it is no reconnect of a connection that keeps dying.
        if (this.noFrame) void this.reloadFrame('lock');
        else void this.connect(true, false, true, true);
      }) ?? null;
  }

  private dropLockWait(): void {
    this.offLock?.();
    this.offLock = null;
  }

  private endRevoked(a: Attempt | null): void {
    this.emptyFrame();
    this.set({
      status: 'closed',
      path: null,
      detail: this.words.ended,
      revoked: true,
      ...(a?.view === true ? { viewEnd: a.viewEnd ?? 'ended' } : {}),
    });
  }

  private letIn(a: Attempt): void {
    if (!a.established || !a.opened) return;
    this.lockTried = false;
  }

  private stopFallback(a: Attempt): void {
    if (a.fallback !== null) clearTimeout(a.fallback);
    a.fallback = null;
  }

  private fallBack(a: Attempt): void {
    a.fallback = null;
    if (a !== this.attempt || this.closed || this.lost !== null || a.viewEnd !== null) return;
    this.relayed = true;
    // A second permit request for this pane, and a relay credential with it: it waits for no
    // turn, but the queue counts it, so the starts after it leave room for it.
    this.d.queue?.charge();
    this.charged = true;
    void this.connect(true, false, true);
  }

  // Nothing waits out a delay that was set while the person, or the network, was away.
  private back(): void {
    this.backAt = Date.now();
    const h = this.held;
    if (h !== null && h.told !== 'offline' && (h.told === null || navigator.onLine)) this.holdAnew(h);
    if (!this.signalingOpen && (this.attempt !== null || this.lost !== null))
      this.d.signaling.ready().catch(() => {});
    this.recheckIn(0);
    void this.look();
  }

  private get justBack(): boolean {
    return Date.now() - this.backAt < BACK_MS;
  }

  private jitter(): number {
    return this.justBack ? 0 : Math.random() * OPEN_JITTER_MS;
  }

  // Whether this page connects again by itself now that a's connection is gone: on the host's word, on the
  // control plane's, or once signaling is back.
  private comesBack(a: Attempt): boolean {
    // A list is asked for again by whoever asked for it, who has to hear at once.
    if (this.d.list !== undefined) return false;
    if (a.established || this.lost !== null) return this.d.limiter.left(this.key) > 0;
    return a.retry;
  }

  // Connecting for HINT_MAX_MS at most, whatever is still tried: a host has given a lost connection up by
  // then. Not counted while the page is hidden, where nobody waits and timers run late.
  private hold(end: Partial<ConnSnapshot>): void {
    this.letGo();
    const h: Held = { end, timer: null, told: null };
    this.held = h;
    const tell = () => {
      if (document.visibilityState !== 'visible') return;
      h.told = 'end';
      this.set(navigator.onLine ? end : { ...FAILED, detail: DEVICE_OFFLINE });
    };
    if (navigator.onLine) h.timer = setTimeout(tell, HINT_MAX_MS);
    else if (this.justBack) h.timer = setTimeout(tell, WAKE_MS);
    else tell();
  }

  private holdAnew(h: Held): void {
    this.set({ status: 'connecting', path: null, detail: '' });
    this.hold(h.end);
  }

  private letGo(): void {
    const h = this.held;
    this.held = null;
    if (h?.timer != null) clearTimeout(h.timer);
  }

  // With signaling up, a machine that lost its power sends no word. Asked for as the page comes back, never
  // on the frame's word: what follows from it is a reconnect.
  private async look(): Promise<void> {
    const a = this.attempt;
    if (a?.established !== true || this.lost !== null || !this.signalingOpen || this.d.list !== undefined)
      return;
    const m = await this.machine().catch(() => undefined);
    if (a !== this.attempt || this.lost !== null || this.closed) return;
    if (m?.status !== 'active' || m.online) return;
    this.startWaiting(this.snap.detail, 'looked');
    this.recheckIn(0);
  }

  // The control plane's word. A connection that is up may outlive it.
  private sayOffline(): void {
    if (this.snap.status === 'open') return;
    if (this.held === null) this.hold(FAILED);
    const h = this.held as Held | null;
    if (h === null) return;
    if (h.timer !== null) clearTimeout(h.timer);
    h.timer = null;
    if (h.told === 'offline') return;
    h.told = 'offline';
    this.set({ status: 'offline', path: null, reconnecting: undefined, detail: MACHINE_OFFLINE });
  }

  private sawSign(): void {
    const now = Date.now();
    const stale =
      this.firstSign !== null &&
      now - this.firstSign > SIGN_STALE_MS &&
      this.lost === null &&
      this.attempt?.restart == null;
    if (this.firstSign === null || stale) this.firstSign = now;
  }

  private mayRestart(a: Attempt, instead: boolean): boolean {
    const now = Date.now();
    a.restarts = a.restarts.filter((t) => now - t < RESTARTS_WINDOW_MS);
    return (
      a === this.attempt &&
      !this.closed &&
      a.established &&
      a.fpH !== null &&
      a.viewEnd === null &&
      (a.restart === null || instead) &&
      !a.noRestart &&
      this.signalingOpen &&
      this.firstSign !== null &&
      now - this.firstSign <= RESTART_START_MS &&
      now - a.restartAt >= RESTART_EVERY_MS &&
      a.restarts.length < RESTARTS_MAX
    );
  }

  private tryRestart(a: Attempt, soft = false, instead = false): boolean {
    if (!this.mayRestart(a, instead)) return false;
    if (a.restart !== null) clearTimeout(a.restart.timer);
    a.restartAt = Date.now();
    a.restarts.push(a.restartAt);
    const r: Restart = {
      phase: 'asking',
      soft,
      timer: setTimeout(() => this.restartFailed(a, r), RESTART_ACCEPT_MS),
      servers: [],
      offerSent: false,
      answered: false,
    };
    a.restart = r;
    if (!soft) this.set({ reconnecting: true });
    // A failed send leaves the deadline to decide.
    this.d.signaling.send({ type: 'connection.restart', cid: a.cid }).catch(() => {});
    return true;
  }

  private async onRestartSignal(a: Attempt, r: Restart, m: CidMessage): Promise<boolean> {
    switch (m.type) {
      case 'connection.restarting': {
        if (r.phase !== 'asking') return true;
        clearTimeout(r.timer);
        r.phase = 'restarting';
        r.soft = false;
        this.set({ reconnecting: true });
        r.servers = m.ice_servers;
        r.timer = setTimeout(() => this.restartFailed(a, r), RESTART_TIMEOUT_MS);
        a.iceIn = 0;
        a.iceOut = 0;
        a.queued = [];
        return true;
      }
      case 'connection.offer': {
        if (r.phase !== 'restarting' || r.offerSent) return true;
        // HP over this permit again, and the first offer's fp_H.
        let same = false;
        try {
          await verifyOffer(this.offerCheck(a, m.hp, m.sdp));
          same = a.fpH !== null && bytesEqual(parseSdpFingerprint(m.sdp), a.fpH);
        } catch (e) {
          if (!(e instanceof ProtocolError)) throw e;
        }
        if (a !== this.attempt || a.restart !== r) return true;
        if (!same) {
          void this.d.signaling.send({
            type: 'connection.client_error',
            cid: a.cid,
            code: 'host_identity_check_failed',
          });
          this.restartFailed(a, r);
          return true;
        }
        r.offerSent = true;
        this.d.host.post({ v: 1, t: 'restart', cid: a.cid, sdp: m.sdp, ice_servers: r.servers });
        for (const c of a.queued) this.d.host.post({ v: 1, t: 'ice', cid: a.cid, candidate: c });
        a.queued = [];
        return true;
      }
      case 'connection.ice':
        if (r.phase !== 'restarting') return false;
        if (++a.iceIn > MAX_ICE) return true;
        if (r.offerSent) this.d.host.post({ v: 1, t: 'ice', cid: a.cid, candidate: m.candidate });
        else a.queued.push(m.candidate);
        return true;
      case 'connection.error':
        this.restartFailed(a, r);
        return true;
      case 'connection.established':
        // One from before the answer is of the restart that this one took the place of.
        if (r.phase !== 'restarting' || !r.answered) return true;
        clearTimeout(r.timer);
        a.restart = null;
        a.restarts.pop();
        this.firstSign = null;
        if (a.opened) this.stopFallback(a);
        this.stopWaiting();
        this.set({
          status: 'open',
          reconnecting: undefined,
          detail: this.relayed ? 'No direct path; relayed.' : relayNote(a, this.d.guest !== undefined),
        });
        return true;
      default:
        return false;
    }
  }

  private offerCheck(a: Attempt, proof: string, offerSdp: string) {
    return {
      cpOrigin: this.d.cpOrigin,
      cid: a.cid,
      machineId: this.d.machineId,
      keyVersion: a.resp.host_key.key_version,
      permit: a.resp.permit,
      hostKey: a.resp.host_key.pub,
      proof,
      offerSdp,
    };
  }

  // Once, and only with the certificate the permit names (fp_b).
  private restartAnswer(a: Attempt, r: Restart, sdp: string): void {
    if (r.phase !== 'restarting' || !r.offerSent || r.answered) return;
    r.answered = true;
    let fp: Uint8Array | null = null;
    try {
      fp = parseSdpFingerprint(sdp);
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e;
    }
    if (fp === null || !bytesEqual(a.fpB, fp)) {
      void this.d.signaling.send({
        type: 'connection.client_error',
        cid: a.cid,
        code: 'answer_fingerprint_mismatch',
      });
      this.restartFailed(a, r);
      return;
    }
    void this.d.signaling.send({ type: 'connection.answer', cid: a.cid, sdp });
  }

  private restartFailed(a: Attempt, r: Restart): void {
    if (a.restart !== r) return;
    clearTimeout(r.timer);
    a.restart = null;
    if (r.soft) {
      // A soft ask never taken changes nothing: an engine that cannot restart.
      return;
    }
    a.noRestart = true;
    a.givenUp = true;
    if (a !== this.attempt || this.closed) return;
    this.abandoned = a.cid;
    this.set({ reconnecting: undefined });
    const l = this.lost;
    if (l !== null) {
      this.recheckIn(this.jitter());
      return;
    }
    if (!this.again()) return;
    if (this.d.limiter.left(this.key) === 0) {
      this.endAttempt('error');
      this.set({ status: 'limited', path: null, detail: 'Too many reconnects; try again in a few minutes.' });
      return;
    }
    void this.connect(true);
  }

  private onOnline(): void {
    this.sawSign();
    this.back();
    // What was begun without a network may never end.
    if (this.lost?.why === 'unloaded') this.lost.wait = RECHECK_MS;
    if (this.d.list === undefined) this.giveUpLoad?.();
    const a = this.attempt;
    if (a === null || this.lost !== null) return;
    this.tryRestart(a, true);
  }

  private onSignalingClose(code: number, reopens: boolean): void {
    this.signalingOpen = false;
    if (this.closed || (this.attempt === null && this.lost === null)) return;
    if (this.attempt?.established === true) this.sawSign();
    if (code === SESSION_ENDED) {
      this.endSignedOut();
      return;
    }
    if (code === USER_MISMATCH) {
      this.endForeign();
      return;
    }
    if (this.attempt !== null && this.attempt.viewEnd !== null) {
      if (!reopens) this.endAttempt('error');
      return;
    }
    if (!reopens) {
      this.endAttempt('error');
      this.set({ status: 'failed', path: null, detail: 'Signaling closed.' });
      return;
    }
    if (this.lost !== null) return;
    this.startWaiting('Signaling lost; reconnecting once it is back.');
    this.recheckLater();
  }

  private startWaiting(detail: string, why: 'looked' | 'unloaded' | null = null): void {
    // The lease bound is its own timer: no check, however slow, holds it up.
    this.lost = {
      why,
      deadline: why === 'unloaded' ? undefined : setTimeout(() => this.waitExpired(), LOST_MAX_MS),
      wait: RECHECK_MS,
      timer: null,
      busy: false,
    };
    if (this.snap.status === 'open') this.set({ detail });
    else if (this.held === null) {
      // A failure already shown is not the last word any more.
      const { status, detail: why } = this.snap;
      const stopped = STOPPED.has(status);
      if (stopped && this.d.limiter.left(this.key) === 0) return;
      this.set({ status: 'connecting', path: null, detail });
      this.hold(stopped ? { ...FAILED, status, detail: why } : FAILED);
    }
  }

  private onSignalingOpen(): void {
    this.signalingOpen = true;
    // A removal while signaling was down reached nobody here, and a list read before now may not show it.
    this.opens++;
    lists.delete(this.d.api);
    const a = this.attempt;
    if (this.lost !== null && a !== null && this.tryRestart(a)) return;
    this.recheckIn(this.jitter());
  }

  private waitExpired(): void {
    if (this.lost === null || this.closed) return;
    this.endAttempt('error');
    this.set({ status: 'closed', path: null, detail: 'Signaling or the machine did not come back in time.' });
  }

  private recheckLater(): void {
    const l = this.lost;
    if (l === null) return;
    this.recheckIn(l.wait * (0.8 + 0.4 * Math.random()));
    l.wait = Math.min(l.wait * 2, RECHECK_MAX_MS);
  }

  // None while one is in flight: it reads the state after its request.
  private recheckIn(ms: number): void {
    const l = this.lost;
    if (l === null || l.busy) return;
    if (l.timer !== null) clearTimeout(l.timer);
    l.timer = setTimeout(() => void this.recheck(), ms);
  }

  private async machine(): Promise<Presence | undefined> {
    if (this.d.guest !== undefined) return guestCheck(this.d.api, this.d.guest.shareId);
    return (await machineList(this.d.api)).machines.find((m) => m.machine_id === this.d.machineId);
  }

  private async recheck(): Promise<void> {
    const l = this.lost;
    if (l === null || this.closed || l.busy) return;
    if (this.snap.viewEnd !== undefined) {
      this.stopWaiting();
      return;
    }
    l.timer = null;
    if (this.attempt?.restart != null) {
      this.recheckLater();
      return;
    }
    l.busy = true;
    const opens = this.opens;
    let machine: Presence | undefined;
    try {
      machine = await this.machine();
    } catch (e) {
      l.busy = false;
      if (this.lost !== l || this.closed) return;
      // user_mismatch has already ended the page: never "revoked".
      if (e instanceof ProblemError && e.problem.code === 'unauthenticated') this.endSignedOut();
      else if (e instanceof ProblemError && e.problem.code === 'user_mismatch') this.endForeign();
      else this.recheckLater();
      return;
    }
    l.busy = false;
    if (this.lost !== l || this.closed) return;
    if (machine?.status === 'active' && this.attempt?.restart != null) {
      this.recheckLater();
      return;
    }
    if (machine?.status === 'active' && opens !== this.opens) {
      this.recheckIn(this.jitter());
      return;
    }
    if (machine?.status !== 'active') {
      const a = this.attempt;
      this.endAttempt('revoked');
      if (this.d.guest !== undefined) this.endRevoked(a);
      else this.set({ status: 'closed', path: null, detail: 'Access was revoked.', revoked: true });
      return;
    }
    if (!machine.online) this.sayOffline();
    else if (this.held?.told === 'offline') this.holdAnew(this.held);
    if (!machine.online || (this.attempt !== null && !this.signalingOpen)) {
      this.recheckLater();
      return;
    }
    if (l.why === 'unloaded') {
      if (!this.again()) return;
      l.busy = true;
      await this.reloadFrame('unloaded');
      if (this.lost === l) {
        l.busy = false;
        this.recheckLater();
      }
      return;
    }
    // Whether it is up is the host's to say: only one it gives up is made anew.
    if (l.why === 'looked' && this.attempt?.noRestart === false) {
      this.firstSign = Date.now();
      if (!this.tryRestart(this.attempt)) this.recheckLater();
      return;
    }
    if (this.d.limiter.left(this.key) === 0) {
      if (this.snap.status === 'open')
        this.set({
          detail: 'Signaling lost; over the reconnect limit, this connection ends with its lease.',
        });
      this.recheckLater();
      return;
    }
    // With an attempt in hand the connection may well be up: signaling dropped, nothing died.
    // Only a pane with no connection left is the page's to put away here.
    if (this.attempt === null && !this.again()) return;
    // What was told emptied a frame that had shown only a saved screen.
    if (this.noFrame) {
      void this.reloadFrame();
      return;
    }
    l.busy = true;
    await this.connect(true, true);
    if (this.lost === l && l.busy) {
      l.busy = false;
      this.recheckLater();
    }
  }

  private stopWaitTimer(): void {
    if (this.waitTimer !== null) clearTimeout(this.waitTimer);
    this.waitTimer = null;
  }

  private stopWaiting(): void {
    const l = this.lost;
    if (l === null) return;
    clearTimeout(l.deadline);
    if (l.timer !== null) clearTimeout(l.timer);
    this.lost = null;
  }

  private endSignedOut(): void {
    this.endAttempt('signout');
    this.set({ status: 'closed', path: null, detail: 'Signed out.' });
  }

  private endForeign(): void {
    this.endAttempt('signout');
    this.set({ status: 'closed', path: null, detail: 'Signed in as someone else.' });
  }

  private answer(a: Attempt, sdp: string, lock?: string): void {
    void this.d.signaling.send({
      type: 'connection.answer',
      cid: a.cid,
      sdp,
      ...(lock === undefined ? {} : { lock }),
    });
    // Counted from here, where the path checks start, not from the permit: a frame slow to
    // answer (a page restoring many panes) has not yet tried a direct path, and the relay
    // would wait on the same answer.
    if (a.transport === 'auto' && this.mayRelay(a.resp)) {
      a.fallback = setTimeout(() => this.fallBack(a), AUTO_FALLBACK_MS);
    }
  }

  // A list is given no relay until it asks for one, only the word that there is none.
  private mayRelay(resp: ConnectionCreateResponse): boolean {
    return this.d.list === undefined ? offersRelay(resp) : resp.relay === undefined;
  }

  private async answerWithLock(a: Attempt, lock: ConnectionLock, sdp: string): Promise<void> {
    let shown: string | undefined;
    try {
      const action = this.d.list === undefined ? actionFor(this.id) : 'sessions.list';
      if (a.fpH === null || action === null) throw new LockStop('refused');
      shown = await lock.answer({
        cid: a.cid,
        permit: a.resp.permit,
        resource: this.id,
        action,
        hostFingerprint: a.fpH,
        browserFingerprint: a.fpB,
      });
    } catch (e) {
      if (a !== this.attempt || this.closed) return;
      this.stopForLock(e instanceof LockStop ? e.what : 'refused');
      return;
    }
    if (a !== this.attempt || this.closed) return;
    this.answer(a, sdp, shown);
    for (const candidate of a.held ?? [])
      void this.d.signaling.send({ type: 'connection.ice', cid: a.cid, candidate });
    a.held = null;
  }

  private onFrame(m: FrameIn): void {
    switch (m.t) {
      case 'ready':
        if (this.ready || this.readyWaiter === null) return;
        this.ready = true;
        this.readyWaiter(m.build);
        this.readyWaiter = null;
        return;
      case 'fp':
        // The frame's fp is accepted only while a prepare awaits it.
        this.fpWaiter?.(m.fp_b);
        return;
      case 'answer': {
        const a = this.attempt;
        if (a === null || m.cid !== a.cid || a.givenUp) return;
        if (a.restart !== null) {
          this.restartAnswer(a, a.restart, m.sdp);
          return;
        }
        if (!a.offerSent || a.answered) return;
        a.answered = true;
        let fp: Uint8Array | null = null;
        try {
          fp = parseSdpFingerprint(m.sdp);
        } catch (e) {
          if (!(e instanceof ProtocolError)) throw e;
        }
        if (fp === null || !bytesEqual(fp, a.fpB)) {
          // The answer must be made with the certificate the permit names.
          void this.d.signaling.send({
            type: 'connection.client_error',
            cid: a.cid,
            code: 'answer_fingerprint_mismatch',
          });
          this.endAttempt('error');
          this.set({ status: 'failed', detail: 'The frame answered with another certificate.' });
          return;
        }
        if (this.d.lock !== undefined) {
          a.held = [];
          void this.answerWithLock(a, this.d.lock, m.sdp);
          return;
        }
        this.answer(a, m.sdp);
        return;
      }
      case 'ice': {
        const a = this.attempt;
        const answered = a?.restart != null ? a.restart.answered : a?.answered === true;
        if (a === null || m.cid !== a.cid || a.givenUp || !answered || ++a.iceOut > MAX_ICE) return;
        sawCandidate(a, 'local', m.candidate);
        if (a.held !== null) {
          a.held.push(m.candidate);
          return;
        }
        void this.d.signaling.send({ type: 'connection.ice', cid: a.cid, candidate: m.candidate });
        return;
      }
      case 'state': {
        const a = this.attempt;
        if (a === null || m.cid !== a.cid || a.viewEnd !== null) return;
        // A frame's state is display only: never a reconnect or a restart.
        if (m.s === 'disconnected') {
          // The hint moves no deadline (firstSign) and holds the status HINT_MAX_MS at most.
          if (this.snap.status !== 'open') return;
          this.set({ reconnecting: true });
          if (this.hintTimer !== null) clearTimeout(this.hintTimer);
          this.hintTimer = setTimeout(() => {
            this.hintTimer = null;
            if (this.attempt?.restart == null && this.snap.reconnecting === true)
              this.set({ reconnecting: undefined });
          }, HINT_MAX_MS);
          const now = Date.now();
          if (now - this.hintAt >= HINT_HEARTBEAT_MS) {
            this.hintAt = now;
            this.d.signaling.send({ type: 'heartbeat', ts: now }).catch(() => {});
          }
          return;
        }
        if (m.s === 'open') {
          // Taken during a restart too: one may begin before the frame's first open, which it never
          // sends again.
          a.opened = true;
          this.letGo();
          this.drew = true;
          this.restored = false;
          if (this.unkept) void this.giveScreen(this.d.screen?.open());
          this.uncertified = 0;
          this.letIn(a);
          if (a.established) this.stopFallback(a);
        }
        const restarting = a.restart !== null && !(a.restart.soft && a.restart.phase === 'asking');
        if (m.s === 'open' && restarting) {
          this.set({ path: m.path ?? null });
          return;
        }
        if (m.s === 'open') {
          this.set({
            reconnecting: undefined,
            status: 'open',
            path: m.path ?? null,
            detail: this.relayed ? 'No direct path; relayed.' : relayNote(a, this.d.guest !== undefined),
          });
        } else if (m.s === 'failed' && a.fallback !== null) {
          // The frame's word does not hasten the relay fallback.
          this.set({
            status: 'connecting',
            path: null,
            detail: 'No direct path yet; the relay is tried next.',
          });
        } else {
          // Said again, it holds nothing for longer.
          if (this.held !== null) return;
          const failed = noPath(a) ? NO_PATH : 'The connection failed.';
          const end: Partial<ConnSnapshot> = {
            status: m.s,
            path: null,
            reconnecting: undefined,
            detail:
              m.s === 'failed'
                ? `${failed} ${relayNote(a, this.d.guest !== undefined)}`.trim()
                : relayNote(a, this.d.guest !== undefined),
          };
          if (STOPPED.has(this.snap.status) || !this.comesBack(a)) {
            this.set(end);
            return;
          }
          this.set({ status: 'connecting', path: null, reconnecting: undefined, detail: '' });
          this.hold(end);
        }
        return;
      }
      case 'view_size': {
        const a = this.attempt;
        if (a === null || m.cid !== a.cid || !a.view || a.viewEnd !== null) return;
        if (!isCells(m.cols) || !isCells(m.rows)) return;
        const was = this.snap.viewSize;
        if (was !== undefined && was.cols === m.cols && was.rows === m.rows) return;
        this.set({ viewSize: { cols: m.cols, rows: m.rows } });
        return;
      }
      case 'stream_end': {
        // Ends the attempt locally only: nothing goes to the engine or the CP, and nothing
        // reconnects.
        const a = this.attempt;
        if (a === null || m.cid !== a.cid || !a.view || a.viewEnd !== null) return;
        if (m.reason !== 'refused' && m.reason !== 'ended') return;
        a.viewEnd = m.reason;
        if (a.fallback !== null) clearTimeout(a.fallback);
        a.fallback = null;
        this.endAttempt('host');
        this.set({
          status: m.reason === 'refused' ? 'failed' : 'closed',
          path: null,
          detail: m.reason === 'refused' ? `${VIEW_TEXT.refused} ${VIEW_TEXT.refusedWhy}` : VIEW_TEXT.ended,
          viewEnd: m.reason,
        });
        return;
      }
      case 'pong':
        // FrameHost took it from this frame's own window only. It ends nothing but the wait for
        // it.
        if (this.liveness.pong() && this.snap.restarted === true && ++this.pongs >= RESTARTED_PONGS)
          this.set({ restarted: undefined });
        return;
      case 'content':
        // App script shares this frame's realm and can send this at will: nothing follows from it.
        if (this.d.resource.ref.kind === 'app' && this.initPosted && !this.closed) this.contentSaid(m.s);
        return;
      case 'screen_keep':
        if (this.initPosted && !this.closed) this.d.screen?.keep(m.at, m.sealed);
        return;
      case 'copy_ask':
        // A question only: the frame cannot grant itself anything; only the user answers, in the
        // dashboard's chrome.
        if (this.d.resource.ref.kind === 'terminal' && this.initPosted && !this.closed)
          this.d.copy?.ask(this);
        return;
      case 'copy_supported':
        if (this.d.resource.ref.kind === 'terminal' && this.initPosted && !this.closed)
          this.d.copy?.supported(this.d.machineId);
        return;
      case 'kept':
        if (this.d.resource.ref.kind === 'terminal' && this.initPosted && !this.closed)
          this.set({ kept: m.on ? true : undefined });
        return;
      default:
        return;
    }
  }

  private contentSaid(word: 'loading' | 'loaded' | 'failed'): void {
    if (word !== 'loading' && word !== 'loaded' && word !== 'failed') return;
    if (this.snap.content === word) return;
    this.set({ content: word });
  }

  // A click, or the dashboard's own finding that the frame is silent (frameDied); never a frame
  // message. The frame comes back in a new element, so the outgoing document's ready, and its
  // pong, fail the source check.
  async reloadFrame(by: 'user' | 'lem' | 'lock' | 'uncertified' | 'unloaded' = 'user'): Promise<void> {
    // A prepare's fp belongs to the frame being replaced.
    if (this.closed || (!this.initPosted && !this.noFrame) || this.prepared !== null) return;
    if ((by === 'user' || by === 'lem') && !this.d.limiter.take(this.key)) return;
    if (by === 'user') this.uncertified = 0;
    this.dropLockWait();
    this.drew = false;
    this.restored = false;
    this.unkept = false;
    // Until it has loaded, a person's press takes the place of one that the page makes by itself.
    this.noFrame = by === 'unloaded';
    if (this.freeTimer !== null) clearTimeout(this.freeTimer);
    this.freeTimer = null;
    this.leaveQueue();
    const prev = this.attempt;
    if (prev !== null && !prev.established) this.abandoned = prev.cid;
    this.endAttempt('user', by === 'unloaded');
    const gen = ++this.generation;
    this.place?.leave();
    this.giveUpLoad?.();
    const wait = this.lost;
    const over = () => gen !== this.generation || this.closed || this.lost !== wait;
    this.relayed = false;
    this.limitedSince = null;
    this.initPosted = false;
    this.ready = false;
    this.pongs = 0;
    this.set({
      ...(this.held?.told != null ? {} : { status: 'connecting', path: null, detail: '' }),
      restarted: by === 'lem' ? true : undefined,
      content: undefined,
      reauth: undefined,
      viewSize: undefined,
      viewEnd: undefined,
      revoked: undefined,
      lock: undefined,
    });
    const screen = this.d.screen?.open();
    let build: string | null;
    try {
      build = await this.load(() => this.d.host.reload(by === 'uncertified'));
    } catch (e) {
      if (over()) return;
      this.notLoaded(e);
      return;
    }
    if (over()) return;
    this.noFrame = false;
    this.stopWaiting();
    this.letGo();
    if (build === null) return;
    if (build !== this.d.build) {
      this.set({ status: 'stale', detail: 'The resource runtime is out of date. Reload the page.' });
      return;
    }
    this.d.host.post(this.initMessage());
    this.initPosted = true;
    void this.giveScreen(screen);
    // Counted above: the connect spends nothing more.
    await this.connect(false);
  }

  private endAttempt(reason: 'user' | 'host' | 'revoked' | 'signout' | 'error', keepWaiting = false): void {
    const a = this.attempt;
    // A prepare in flight stays awaited: its fp goes to the next connect, or by the generation to
    // nobody.
    if (!keepWaiting) {
      this.stopWaiting();
      this.letGo();
    }
    if (a === null) return;
    this.attempt = null;
    if (a.fallback !== null) clearTimeout(a.fallback);
    a.fallback = null;
    if (a.restart !== null) clearTimeout(a.restart.timer);
    a.restart = null;
    if (this.snap.reconnecting === true) this.set({ reconnecting: undefined });
    a.off();
    this.d.host.post({ v: 1, t: 'close', cid: a.cid, reason });
  }

  close(reason: 'user' | 'signout' = 'user'): void {
    this.closed = true;
    this.stopWaitTimer();
    if (this.hintTimer !== null) clearTimeout(this.hintTimer);
    this.hintTimer = null;
    if (this.freeTimer !== null) clearTimeout(this.freeTimer);
    this.freeTimer = null;
    this.generation++;
    this.leaveQueue();
    this.place?.leave();
    this.offEvents();
    this.dropLockWait();
    this.endAttempt(reason);
    this.d.host.unmount();
    this.set({ status: 'closed', path: null });
  }
}

function offersRelay(resp: ConnectionCreateResponse): boolean {
  return resp.ice_servers.some(
    (s) =>
      s.credential !== undefined &&
      s.credential !== '' &&
      s.urls.some((u) => u.startsWith('turn:') || u.startsWith('turns:')),
  );
}

// Null when unknown: the frame then scrolls. A wrong guess is a drag that does nothing; a wrong
// note
// would send the owner to reinstall.
export function touchScrollByVersion(engineVersion: string | undefined): boolean | null {
  if (parseVersion(engineVersion) === null) return null;
  return newerEngineNeeded('touchScrollback', engineVersion) === null;
}

type Presence = Pick<MachineSummary, 'status' | 'online'>;

async function guestCheck(api: ConnectionApi, shareId: string): Promise<Presence | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the share did not answer')), CHECK_TIMEOUT_MS);
  });
  try {
    const p = await Promise.race([api.sharedPresence(shareId), late]);
    return { status: 'active', online: p.online };
  } catch (e) {
    if (e instanceof ProblemError && e.problem.code === 'not_found') return undefined;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const WAIT_AGAIN = new Set(['rate_limited', 'unavailable']);

// Timed out: a half-open TCP connection after a blip must not stop the checks.
const lists = new WeakMap<ConnectionApi, { at: number; list: Promise<MachineListResponse> }>();
function machineList(api: ConnectionApi): Promise<MachineListResponse> {
  const now = Date.now();
  const got = lists.get(api);
  if (got !== undefined && now - got.at < SHARE_MS) return got.list;
  const ctl = new AbortController();
  const list = new Promise<MachineListResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      ctl.abort();
      reject(new Error('the machine list did not answer'));
    }, CHECK_TIMEOUT_MS);
    api.machines({ signal: ctl.signal }).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error('the machine list failed'));
      },
    );
  });
  lists.set(api, { at: now, list });
  return list;
}
