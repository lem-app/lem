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
 * One resource's connection, driven by the dashboard. The dashboard
 * decides; the frame only executes:
 *
 *   1. frame ready (build checked; reloaded once on a mismatch), then init
 *   2. prepare; the frame's fp is accepted only while awaited, and one
 *      prepare is in flight at a time (a connect meanwhile takes its fp)
 *   3. POST /v1/connections {user, machine, resource, fp_b, transport,
 *      and replaces: 14} ->
 *      permit. user is the user the page was built for (deps.userId, the
 *      one its origins are labelled with), never one read at call time. A
 *      refusal as another user than the session's (user_mismatch: the
 *      browser signed in as someone else in another tab), from this or any
 *      request, ends this page's sign-in (the API's one handler, HttpApi);
 *      here it closes the connection, with no retry and no reconnect
 *   4. signaling connection.open {cid}
 *   5. connection.offer: verifyOffer (fp_H by the strict grammar, HP over
 *      M_host rebuilt from this page's own values) BEFORE the frame sees
 *      the offer, so before setRemoteDescription; else client_error
 *   6. the frame's answer must carry fp_b; else client_error
 *   7. ICE both ways, at most 100 per cid each way
 *   8. connection.closed from the host: reconnect, within the cap, unless
 *      revoked. A frame's own state message never causes a reconnect.
 *   9. signaling lost (a CP restart, a network blip): the frame stays up,
 *      since the data channel is peer to peer and the host keeps it until
 *      its lease lapses. No CP, restarted or
 *      not, extends it again: its lease is tied to the socket that opened
 *      it, and a new socket cannot adopt it. So the machine list is checked
 *      until signaling is open again and the machine online; then the
 *      connection reconnects, within the cap. It ends at once on 4001
 *      (signed out) or any close that is not reopened, and at the first
 *      check that finds the session or the machine gone, also over the cap,
 *      when no reconnect is possible. A permit refused as rate_limited or
 *      unavailable goes back to waiting, the reconnect refunded. The wait
 *      ends after a lease (300 s), by when its host has ended the connection.
 *  10. a relay-only reconnect (8, 9, or the user's) refused with
 *      connection.error is tried once more after RELAY_RETRY_MS, spending
 *      nothing: the relay's quota can still count the old connection's
 *      allocations for a second. connection.error comes
 *      from the host, or from the CP itself when the machine is not
 *      connected (`rejected`); a refusal that is permanent is tried once
 *      too, and fails about RELAY_RETRY_MS later. Never a frame's message.
 *      A permit the retry is refused as rate_limited or unavailable goes
 *      back to waiting, as in 9.
 *  11. an 'auto' attempt its host has not reported established, and its
 *      frame open, within AUTO_FALLBACK_MS is replaced, once, by a relay-only one, when the
 *      CP handed out a relay: on 'auto' the host has no relay of its own
 *      so a host whose UDP does not reach the relay is
 *      reached only that way (the v0.1.0 field report: a VM behind NAT).
 *      It spends no reconnect. Later automatic reconnects (8, 9) of the
 *      connection go relay-only at once; the user's own reconnect tries
 *      'auto' again. Only the dashboard's timer, the CP's
 *      connection.established and the frame's open together decide: a
 *      connection established whose data channel never opens has nothing
 *      else to end it; a frame's open alone never does.
 *  12. the relay allowance: when the CP hands out
 *      no relay because the user's monthly allowance is used up, or the
 *      relay meter is not reporting, the permit says so (relay) and the
 *      connection is direct only, which its detail says (RELAY_NOTE); a
 *      relay-only one is refused (relay_exhausted, or unavailable, which
 *      waits as in 9). Without a relay, 11 does not fall back.
 *  13. a guest's view (a "Can view" permit: offerMode puts mode "view" on
 *      the frame's offer). The frame's view_size and
 *      stream_end are taken for this attempt's cid alone: the size is two
 *      numbers for the tab's header, and sends nothing; the end is the tab's
 *      end state, in the dashboard's own words, and ends the attempt
 *      locally: one close to the frame, the cid's signaling subscription
 *      and any wait of 9 dropped. Nothing goes to the engine or the CP, and
 *      nothing reconnects: no 11, no recheck of 9, no retry of 10; Try
 *      again is the user's.
 *  14. an attempt replaced before the CP said it was established (the
 *      fallback of 11, a reconnect, the user's Try again) is named in the
 *      next permit request (replaces): the CP stops counting it before it
 *      counts that request, so a guest's own two connections are not used
 *      up by one the page gave up, which its host would otherwise hold
 *      until its handshake timed out.
 *  15. an app's frame says whether its content frame has shown a document
 *      (content: loading, loaded, failed). Display only: the pane's hint
 *      and its Reload, which is the user's (reloadFrame: the frame loaded
 *      again and a new connection, counted by the limiter). App script can
 *      forge the word, so nothing else follows from it.
 *  16. a failure with no path at all says so (NO_PATH), instead of "The
 *      machine refused the connection." or "The connection failed.": the
 *      host offered (its permit was taken), the frame and the host each
 *      ended their candidates, and none on either side was server-reflexive
 *      or relay (no STUN or relay answered: a deployment whose relay does
 *      not resolve). Only what this page saw itself decides it: the CP's
 *      connection.error stays one uniform code, and a refusal before an
 *      offer reads as it always did. Display only (app script can forge
 *      the frame's candidates): nothing is retried or sent for it.
 *  17. an ICE restart: an established connection whose path may
 *      be gone is taken back on the same peer connection (the same DTLS
 *      and SCTP associations, so the terminal's bytes in flight either way
 *      are carried once a path is back), instead of a new connection. D
 *      asks (signaling connection.restart) on its own events and the
 *      engine's word, never on the frame's: (a) its signaling socket
 *      reopened after a close, (b) `online` fired, (c) the host said the
 *      connection's ICE went disconnected (connection.disconnected). (b)
 *      asks on the socket the page has, which is the connection's own (the
 *      CP takes it without a probe); a refusal, or no answer within
 *      RESTART_ACCEPT_MS, changes nothing: no reconnect, nothing counted,
 *      so against an engine that cannot restart (v0.1.10) `online` is what
 *      it was. The page cannot tell an engine's versions; the CP's refusal
 *      says it. The frame's `disconnected` is a hint: D says it is
 *      reconnecting (for HINT_MAX_MS at most) and sends a heartbeat, which
 *      the CP does not answer. Deadlines from the first sign of the cut
 *      that D itself saw (the socket's close, `offline`, the host's
 *      disconnected; never the frame's word, which cannot move them): no
 *      restart asked after RESTART_START_MS; connection.restarting within
 *      RESTART_ACCEPT_MS of the ask; connection.established within
 *      RESTART_TIMEOUT_MS of connection.restarting. One in flight, one per
 *      RESTART_EVERY_MS, at most RESTARTS_MAX in RESTARTS_WINDOW_MS. The
 *      host's new offer passes 5 again (HP over this permit) and its fp_H
 *      must be the first offer's; the frame's answer must carry fp_b;
 *      ICE is counted again from each restart. Anything else, a
 *      refusal (connection.error, the same for an engine below the
 *      restart's version) or a deadline missed ends the attempt and falls
 *      back to the full reconnect of 8/9, within the cap, naming the cid in
 *      replaces (14), and that attempt is never asked about again; over
 *      the cap it ends, as `limited`. Only D's timers and the CP's messages
 *      decide; a frame's state never does.
 *
 * No frame message requests a permit: step 3 runs only from connect(),
 * which only the user (open, reconnect), a host close, a signaling
 * recovery (9) and a restart's fallback (17) call.
 */

import {
  bytesEqual,
  decodeBase64Url,
  parseSdpFingerprint,
  verifyOffer,
  ProtocolError,
} from '@lem/runtime/lem-protocol.js';
import { ProblemError, type Api } from '@/api/client';
import { newerEngineNeeded } from '@/lib/engine-features';
import { parseVersion } from '@/lib/engine-version';
import { USER_MISMATCH, type CidMessage, type Signaling } from '@/api/signaling';
import type {
  ConnectionCreateResponse,
  FrameIn,
  FrameInit,
  IceServer,
  InventoryItem,
  MachineListResponse,
  MachineSummary,
  Transport,
} from '@/api/types';
import type { FrameHostLike } from './frame-host';
import type { ProgramCopy } from './program-copy';
import type { ReconnectLimiter } from './reconnect';

export const MAX_ICE = 100;
const FP_TIMEOUT_MS = 10_000;
const READY_TIMEOUT_MS = 15_000;
/** Signaling lost: how long a connection waits for it and its machine (the
 * lease: its host has ended it by then), and the checks of
 * the machine list meanwhile: 1 s doubling to 8 s, ±20 %, and at once when
 * a socket opens. */
export const LOST_MAX_MS = 300_000;
export const RECHECK_MS = 1_000;
const RECHECK_MAX_MS = 8_000;
/** A check of the machine list that has not answered by then has failed. */
export const CHECK_TIMEOUT_MS = 5_000;
/** A socket opens for every page at once after a CP restart: the check that
 * follows is put off by up to this long, so that pages and tabs spread out. */
export const OPEN_JITTER_MS = 2_000;
/** A machine list read this recently (or still being read) serves every
 * connection of the page. */
const SHARE_MS = 1_000;
/** The signaling close that ends the session (wire catalogue). */
const SESSION_ENDED = 4001;
/** 17. The restart's deadlines: 12 + 4 + 10 s is inside the
 * host's ICE failure (about 30 s), at which it ends the connection, and
 * Firefox's DTLS close (about 25 s). */
export const RESTART_START_MS = 12_000;
export const RESTART_ACCEPT_MS = 4_000;
export const RESTART_TIMEOUT_MS = 10_000;
/** 17. At most one restart a connection in this long, and RESTARTS_MAX in
 * RESTARTS_WINDOW_MS (the CP's budget). */
export const RESTART_EVERY_MS = 5_000;
export const RESTARTS_MAX = 6;
export const RESTARTS_WINDOW_MS = 300_000;
/** 17. A frame's disconnected sends at most one heartbeat in this long. */
const HINT_HEARTBEAT_MS = 5_000;
/** 17. A frame's disconnected shows "Reconnecting" this long at most: the
 * browser's own ICE has failed by then (about 30 s), and a frame (an app's
 * script) cannot hold the status longer. */
export const HINT_MAX_MS = 30_000;
/** 17. A first sign with nothing after it this long is stale: a connection
 * that lived on past the whole restart budget (12 + 4 + 10 s) and the
 * host's ICE failure was not cut then. */
const SIGN_STALE_MS = RESTART_START_MS + RESTART_ACCEPT_MS + RESTART_TIMEOUT_MS;

export type ConnStatus =
  'loading' | 'connecting' | 'open' | 'closed' | 'failed' | 'identity_failed' | 'limited' | 'stale';

export interface ConnSnapshot {
  status: ConnStatus;
  path: 'direct' | 'relay' | null;
  transport: Transport;
  reconnectsLeft: number;
  detail: string;
  /** Refused until the user signs in again (a guest's Can type needs a
   * sign-in within 12 hours): the tab offers it. */
  reauth?: true;
  /** The stream watches only (a guest's Can view): no input reaches the
   * terminal, and the tab says so. Absent: it takes input. */
  view?: true;
  /** A view's size, the owner's window in cells, as its frame last said
   * (view_size). Display only: it feeds nothing sent anywhere. */
  viewSize?: { cols: number; rows: number };
  /** A view's stream ended, as its frame said (stream_end), or its access
   * was revoked: the tab shows the end, and nothing reconnects by itself. */
  viewEnd?: 'refused' | 'ended';
  /** A guest's access ended, as the control plane said (connection.closed
   * revoked, or the share gone while signaling was lost). */
  revoked?: true;
  /** An app: whether its frame has shown a document yet, as the frame last
   * said (content). Display only, and forgeable by the app's script: it
   * shows a hint with a Reload the user may press, and nothing else. Absent:
   * the frame has said nothing yet. */
  content?: 'loading' | 'loaded' | 'failed';
  /** 17. An open connection whose path is being brought back: a restart in
   * flight, or its ICE said disconnected (the frame's hint). Display only:
   * the frame and its terminal stay. */
  reconnecting?: true;
}

/**
 * What the frame is told of a connection's stream mode, on its offer (the
 * message that opens the connection, after the permit): {mode: 'view'}
 * for a guest's view permit, nothing for one that controls (the frame's
 * default), and null for a permit not to be used: a guest's that does not
 * say. The owner's own connections always control, whatever a permit says.
 * An app has no mode, a guest's included (Can use): a guest's app permit
 * that names one is not used.
 */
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

/** A view's size in cells: an integer 2..1000 (the wire's rule, checked
 * again here before it is shown). */
const isCells = (n: unknown): n is number =>
  Number.isInteger(n) && (n as number) >= 2 && (n as number) <= 1000;

/** What a connection asks of the control plane: a permit (3), and, while
 * signaling is lost (9), the machine list or a guest's share presence. The
 * dashboard's API on cp_origin; in a tab shell, its tab session's
 * (tab/session.ts). */
export type ConnectionApi = Pick<Api, 'createConnection' | 'machines' | 'sharedPresence'>;

export interface ConnectionDeps {
  cpOrigin: string;
  build: string;
  userId: string;
  machineId: string;
  /** The machine's engine version as the inventory last read it (a
   * terminal's init says from it whether the engine takes touch scroll);
   * undefined when not known. */
  engineVersion?: string;
  resource: InventoryItem;
  api: ConnectionApi;
  signaling: Signaling;
  host: FrameHostLike;
  limiter: ReconnectLimiter;
  transport?: Transport;
  /** Program copy: this browser's decision per machine (a terminal's init
   * and copy messages carry it; its copy_ask goes here). */
  copy?: ProgramCopy;
  /** A terminal or app another user shares with this one: the connection
   * names the share (a guest permit), program copy is Off, and while
   * signaling is lost the share's presence, not the machine list, says
   * whether to wait. An app's init names this page's user, as every frame
   * does: the guest's own label. */
  guest?: { shareId: string };
  /** An app's first path and query, which only a tab shell gives, after
   * its interstitial's click (init.path): the first
   * connection's init only. Absent: the front page. */
  path?: string;
}

/** What a view says when its stream ends (stream_end): fixed words, never
 * the engine's. */
export const VIEW_TEXT = {
  refused: "This terminal can't be viewed yet.",
  /** Why: an engine from before sharing, or a session from before it
   * as lib/engine-features.ts says it elsewhere. */
  refusedWhy: 'Its machine needs a newer Lem Engine.',
  ended: 'The view ended.',
} as const;

/** What a guest connection says when it is refused or ended. */
export const GUEST_TEXT = {
  gone: 'This terminal is no longer shared with you.',
  ended: 'Your access to this terminal ended.',
  reauth: 'Sign in again to type in this terminal.',
  limit: 'This terminal has as many people connected as its owner allows. Try again later.',
  perPerson: 'You already have this terminal open in two places.',
  mode: 'Lem did not say how to open this terminal.',
} as const;

type GuestWords = Record<keyof typeof GUEST_TEXT, string>;

/** The same, for an app shared with the user. No sign-in is
 * asked of an app's guest; a permit that names a mode is not used. Its
 * not_found is uniform: no longer shared, or the owner's engine session
 * below version 4, or app sharing off; so "may". */
export const GUEST_APP_TEXT: GuestWords = {
  gone: "You can't open this app right now. It may no longer be shared with you.",
  ended: 'Your access to this app ended.',
  reauth: 'Sign in again to use this app.',
  limit: 'This app has as many people connected as its owner allows. Try again later.',
  perPerson: 'You already have this app open in two places.',
  mode: "Lem couldn't open this app.",
};

/** A guest connection's words, by what it connects to. */
export const guestText = (kind: 'terminal' | 'app'): GuestWords =>
  kind === 'app' ? GUEST_APP_TEXT : GUEST_TEXT;

interface Attempt {
  cid: string;
  resp: ConnectionCreateResponse;
  fpB: Uint8Array;
  offerSent: boolean;
  answered: boolean;
  iceIn: number;
  iceOut: number;
  queued: string[];
  off: () => void;
  /** A relay-only reconnect refused with connection.error is tried once
   * more (10). */
  retry: boolean;
  /** What this attempt asked for: the user's choice, or relay after 11. */
  transport: Transport;
  /** 11: the fallback's timer, until the host reports established and the
   * frame says open. */
  fallback: ReturnType<typeof setTimeout> | null;
  /** The frame said open. */
  opened: boolean;
  /** The CP said connection.established: never replaced (14). */
  established: boolean;
  /** The frame was offered a view (offerMode). */
  view: boolean;
  /** How the view's stream ended (stream_end, or a revoke), once it has:
   * the attempt's end stays on screen, and nothing reconnects it but the
   * user. */
  viewEnd: 'refused' | 'ended' | null;
  /** 16. What this page saw of the attempt's candidates: how many were
   * server-reflexive or relay (what only STUN and TURN give), and whether
   * its frame and its host each said they had gathered all. */
  paths: { reflexive: number; localDone: boolean; remoteDone: boolean };
  /** 17. fp_H of the first offer, verified (5): every restart offer's must
   * be the same. */
  fpH: Uint8Array | null;
  /** 17. The restart in flight, if any. */
  restart: Restart | null;
  /** 17. When restarts were asked (the last RESTARTS_WINDOW_MS). */
  restarts: number[];
  /** 17. A restart was refused or missed a deadline: never asked again. */
  noRestart: boolean;
  /** 17. Given up after a restart failed: the frame's answer and
   * candidates for it are not sent on. */
  givenUp: boolean;
}

/** 17. One restart: asked (until connection.restarting), then restarting
 * (until connection.established), each under its own deadline. */
interface Restart {
  phase: 'asking' | 'restarting';
  /** Asked on `online` alone (b): until the CP takes it, a refusal or no
   * answer changes nothing. */
  soft: boolean;
  timer: ReturnType<typeof setTimeout>;
  /** The fresh servers of connection.restarting, for the frame. */
  servers: IceServer[];
  /** The host's new offer passed the checks and went to the frame. */
  offerSent: boolean;
  /** The frame's answer passed the check and went to the CP. */
  answered: boolean;
}

/** 16. What a connection says when it failed with no path at all. */
export const NO_PATH = 'No network path to this machine.';

/** 16. A candidate line's type ("candidate:1 1 udp 1 192.0.2.1 9 typ
 * host" is host), or ''. */
export function candidateType(candidate: string): string {
  return / typ ([a-z]+)(?: |$)/.exec(candidate)?.[1] ?? '';
}

/** 16. One candidate the page passed on, from the frame (local) or the
 * host (remote); '' is that side's end of candidates. */
function sawCandidate(a: Attempt, side: 'local' | 'remote', candidate: string): void {
  if (candidate === '') {
    if (side === 'local') a.paths.localDone = true;
    else a.paths.remoteDone = true;
    return;
  }
  const t = candidateType(candidate);
  if (t === 'srflx' || t === 'relay') a.paths.reflexive++;
}

/** 16. The attempt failed with no path to try: its host offered (so its
 * permit was taken), both ends had gathered everything, and neither had a
 * server-reflexive or relay candidate. Only what this page saw itself. */
function noPath(a: Attempt): boolean {
  return a.offerSent && a.answered && a.paths.localDone && a.paths.remoteDone && a.paths.reflexive === 0;
}

/** 10. A relay-only reconnect refused with connection.error (by its host,
 * or by the CP when the machine is not connected) waits this long and is
 * tried once more, spending nothing: coturn counts a closed allocation off
 * about a second after its zero-lifetime Refresh, so the reconnect after a
 * CP restart can be refused (486) while the old connection's allocations
 * are still counted, and then the host's ICE finds no relay pair. */
export const RELAY_RETRY_MS = 2_000;

/** 11. How long an 'auto' attempt has to be established before the relay
 * is tried. A path through the browser's relay is nominated by the host
 * 8 s after its checks start (internal/engine/host relayAcceptanceMinWait): such a
 * tab opened 8.1-8.4 s after the click in the harness (e2e nat.spec.ts,
 * TestBehindNAT), which leaves a slow network over 6 s more. */
export const AUTO_FALLBACK_MS = 15_000;

/** 12. What a connection says when the CP handed out no relay. The
 * allowance used up is the connection's pool's: a guest
 * connection's is the shared one, the user's own the other. */
export const RELAY_NOTE = {
  exhausted: 'Direct only: relay allowance for your machines used up.',
  sharedExhausted: 'Direct only: relay allowance for what is shared with you used up.',
  unavailable: 'Direct only: the relay is unavailable right now.',
} as const;

/** 12. The used-up note for a connection, guest or not. */
export function exhaustedNote(guest: boolean): string {
  return guest ? RELAY_NOTE.sharedExhausted : RELAY_NOTE.exhausted;
}

/** 12. The note for an attempt's permit, or ''. */
function relayNote(a: Attempt, guest: boolean): string {
  if (a.resp.relay === undefined) return '';
  return a.resp.relay === 'exhausted' ? exhaustedNote(guest) : RELAY_NOTE.unavailable;
}

export class ResourceConnection {
  private readonly d: ConnectionDeps;
  private snap: ConnSnapshot;
  private readonly listeners = new Set<() => void>();
  private ready = false;
  private reloaded = false;
  private readyWaiter: ((build: string) => void) | null = null;
  private fpWaiter: ((fp: string) => void) | null = null;
  /** The prepare in flight, if any (2). */
  private prepared: Promise<string> | null = null;
  private initPosted = false;
  /** A tab shell's path (ConnectionDeps.path), taken by the first init
   * only: no later init, however it comes, carries it. */
  private path: string | undefined;
  private attempt: Attempt | null = null;
  private generation = 0;
  private closed = false;
  /** Set while signaling is lost under a live attempt, and while a
   * refused reconnect waits to try again (step 9). */
  private lost: {
    deadline: ReturnType<typeof setTimeout>;
    wait: number;
    timer: ReturnType<typeof setTimeout> | null;
    busy: boolean; // a check or a reconnect is in flight
  } | null = null;
  private signalingOpen = true;
  /** 11: an 'auto' attempt fell back to the relay; automatic reconnects
   * go relay-only until the user reconnects. */
  private relayed = false;
  /** 14: the cid of an attempt ended before it connected, until a
   * connection request names it (replaces). */
  private abandoned: string | null = null;
  /** 17. The first sign of a cut since the connection was last known
   * whole (ms since the epoch), or null. */
  private firstSign: number | null = null;
  /** 17. When the frame's hint last sent a heartbeat. */
  private hintAt = 0;
  /** 17. Ends a hint's "Reconnecting" (HINT_MAX_MS). */
  private hintTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly offEvents: () => void;

  constructor(d: ConnectionDeps) {
    this.d = d;
    this.path = d.path;
    this.snap = {
      status: 'loading',
      path: null,
      transport: d.transport ?? 'auto',
      reconnectsLeft: d.limiter.left(d.resource.ref.id),
      detail: '',
    };
    d.host.onMessage = (m) => this.onFrame(m);
    const offOpen = d.signaling.onOpen(() => this.onSignalingOpen());
    const offClose = d.signaling.onClose((code, reopens) => this.onSignalingClose(code, reopens));
    // A hidden tab's timers are throttled (Chrome: once a minute after five
    // minutes hidden): a tab shown again checks at once.
    const onVisible = () => {
      if (document.visibilityState === 'visible') this.recheckIn(0);
    };
    document.addEventListener('visibilitychange', onVisible);
    // 17. The browser's network changed: a first sign of a cut, and on
    // online (b) the socket is dropped and opened again, whose opening asks
    // for the restart (a).
    const onOffline = () => this.sawSign();
    const onOnline = () => this.onOnline();
    // (No window where a test runs this outside a browser.)
    const win = typeof window === 'undefined' ? null : window;
    win?.addEventListener('offline', onOffline);
    win?.addEventListener('online', onOnline);
    // Another tab of this resource took a reconnect: they share them.
    const offLimit = d.limiter.onChange((id) => {
      if (id === d.resource.ref.id && this.snap.reconnectsLeft !== d.limiter.left(id)) this.set({});
    });
    // The machine's program-copy decision changed (or was asked about
    // again): a terminal's frame is told.
    const offCopy =
      d.copy !== undefined && d.resource.ref.kind === 'terminal'
        ? d.copy.onDecision((m) => {
            if ((m === null || m === d.machineId) && this.initPosted && !this.closed) this.postCopy();
          })
        : () => {};
    this.offEvents = () => {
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

  /** The keys go to the frame (after Allow, so the write it holds can go on). */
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
    this.snap = { ...this.snap, ...p, reconnectsLeft: this.d.limiter.left(this.d.resource.ref.id) };
    for (const fn of this.listeners) fn();
  }

  /** What a guest connection says, by what it connects to. */
  private get words(): Record<keyof typeof GUEST_TEXT, string> {
    return guestText(this.d.resource.ref.kind);
  }

  private initMessage(): FrameInit {
    const r = this.d.resource;
    if (r.ref.kind === 'app' && 'upstream' in r) {
      const path = this.path;
      this.path = undefined;
      return {
        v: 1,
        t: 'init',
        kind: 'app',
        user_id: this.d.userId,
        machine_id: this.d.machineId,
        resource_id: r.ref.id,
        upstream: { port: r.upstream.port, family: r.upstream.family },
        ...(path === undefined ? {} : { path }),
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
    };
  }

  /** Mounts the frame and makes the first connection. */
  async start(parent: HTMLElement): Promise<void> {
    let build: string;
    try {
      const first = this.waitReady();
      this.d.host.mount(parent);
      build = await first;
      if (build !== this.d.build && !this.reloaded) {
        // On a build mismatch the frame is reloaded once.
        this.reloaded = true;
        this.ready = false;
        const second = this.waitReady();
        this.d.host.reload();
        build = await second;
      }
    } catch (e) {
      this.set({ status: 'failed', detail: e instanceof Error ? e.message : 'The frame did not load.' });
      return;
    }
    if (this.closed) return;
    if (build !== this.d.build) {
      this.set({ status: 'stale', detail: 'The resource runtime is out of date. Reload the page.' });
      return;
    }
    this.d.host.post(this.initMessage());
    this.initPosted = true;
    // Paused before init went (a tab's switch): init carries the mode, and
    // the pause follows it before any stream opens.
    if (this.d.copy?.paused(this.d.machineId) === true && this.d.resource.ref.kind === 'terminal')
      this.postCopy();
    await this.connect(false);
  }

  /** 2. The frame's fp, from one prepare at a time. The frame makes a new
   * certificate per prepare and reports the fp of its latest only, and an
   * fp does not say which prepare it answers: a prepare sent while another's
   * fp was on its way got that fp, a certificate the frame no longer held,
   * and the answer then failed step 6 (e2e nat.spec.ts, "Relay only"
   * clicked as the tab opened). So a connect while a prepare is in flight
   * takes that prepare's fp: no permit has named its certificate yet. */
  private prepare(): Promise<string> {
    if (this.prepared !== null) return this.prepared;
    const p = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fpWaiter = null;
        this.prepared = null;
        reject(new Error('the frame made no certificate'));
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

  private waitReady(): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiter = null;
        reject(new Error('the frame did not load'));
      }, READY_TIMEOUT_MS);
      this.readyWaiter = (b) => {
        clearTimeout(timer);
        resolve(b);
      };
    });
  }

  /** User actions: reconnect, optionally switching transport. */
  async reconnect(transport?: Transport): Promise<void> {
    if (transport) this.set({ transport });
    this.relayed = false; // the user's own reconnect tries 'auto' again
    await this.connect(true);
  }

  /** recovery: the reconnect of step 9, which keeps the wait until the
   * permit is issued. */
  private async connect(isReconnect: boolean, recovery = false, retry = false): Promise<void> {
    // Before init the frame drops a prepare: start() connects then, with
    // the transport the user chose meanwhile, spending nothing.
    if (this.closed || !this.initPosted) return;
    const id = this.d.resource.ref.id;
    if (isReconnect && !retry && !this.d.limiter.take(id)) {
      this.set({ status: 'limited', detail: 'Too many reconnects; try again in a few minutes.' });
      return;
    }
    // 14. The attempt this one replaces, if it never connected: the CP
    // stops counting it at once (its host would hold it until its handshake
    // times out). Kept until a request carried it: a connect that a later
    // one overtakes before asking leaves it to that one.
    const prev = this.attempt;
    if (prev !== null && !prev.established) this.abandoned = prev.cid;
    this.endAttempt('user', recovery);
    const gen = ++this.generation;
    const fallingBack = this.relayed && this.snap.transport === 'auto';
    this.firstSign = null;
    this.set({
      status: 'connecting',
      path: null,
      detail: fallingBack ? 'No direct path; trying the relay.' : '',
      reauth: undefined,
      viewSize: undefined,
      viewEnd: undefined,
      revoked: undefined,
      reconnecting: undefined,
    });
    try {
      // 2. prepare, and the frame's fingerprint, accepted only now.
      const fp = await this.prepare();
      if (gen !== this.generation || this.closed) return;
      // 3. The permit, bound to that certificate.
      const transport: Transport = fallingBack ? 'relay' : this.snap.transport;
      const replaces = this.abandoned ?? undefined;
      // Taken by this request, whatever its answer: the CP decided it first.
      this.abandoned = null;
      const resp = await this.d.api.createConnection({
        user_id: this.d.userId,
        machine_id: this.d.machineId,
        resource: id,
        fp_b: fp,
        transport,
        ...(this.d.guest === undefined ? {} : { share_id: this.d.guest.shareId }),
        ...(replaces === undefined ? {} : { replaces }),
      });
      if (gen !== this.generation || this.closed) return;
      const mode = offerMode(this.d.guest !== undefined, resp.mode, this.d.resource.ref.kind);
      if (mode === null) {
        // Not opened: a guest permit that does not say its mode.
        if (recovery) this.stopWaiting();
        this.set({ status: 'failed', path: null, detail: this.words.mode });
        return;
      }
      this.set({ view: 'mode' in mode ? true : undefined });
      if (recovery) this.stopWaiting();
      const a: Attempt = {
        cid: resp.cid,
        resp,
        fpB: decodeBase64Url(fp),
        offerSent: false,
        answered: false,
        iceIn: 0,
        iceOut: 0,
        queued: [],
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
        noRestart: false,
        givenUp: false,
      };
      this.attempt = a;
      const note = relayNote(a, this.d.guest !== undefined);
      if (note !== '') this.set({ detail: note });
      if (transport === 'auto' && offersRelay(resp)) {
        a.fallback = setTimeout(() => this.fallBack(a), AUTO_FALLBACK_MS);
      }
      a.off = this.d.signaling.onCid(resp.cid, (m) => void this.onSignal(a, m));
      // 4.
      await this.d.signaling.send({ type: 'connection.open', cid: resp.cid });
    } catch (e) {
      if (gen !== this.generation) return;
      if (e instanceof ProblemError && e.problem.code === 'user_mismatch') {
        // 3. The session is another user's now: nothing is tried again.
        // The API has ended the page's sign-in (its frames go with it).
        this.endForeign();
        return;
      }
      if (retry && this.lost === null && e instanceof ProblemError && WAIT_AGAIN.has(e.problem.code)) {
        // 10. The retry spent nothing; its refused permit waits as 9 does.
        this.startWaiting('Waiting to reconnect.');
        this.recheckLater();
        return;
      }
      const l = this.lost;
      if (recovery && l !== null && e instanceof ProblemError && WAIT_AGAIN.has(e.problem.code)) {
        // A burst of reconnects after a restart, or an engine not yet
        // routable: the reconnect is not spent, and the wait goes on.
        this.d.limiter.refund(id);
        l.busy = false;
        this.set({ status: 'connecting', path: null, detail: 'Waiting to reconnect.' });
        this.recheckLater();
        return;
      }
      this.stopWaiting();
      if (this.d.guest !== undefined && e instanceof ProblemError) {
        const code = e.problem.code;
        if (code === 'not_found') {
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
    // 17. A restart in flight takes its own messages.
    if (a.restart !== null && (await this.onRestartSignal(a, a.restart, m))) return;
    switch (m.type) {
      case 'connection.disconnected':
        // 17 (c): the host's word that the path is gone.
        if (!a.established) return;
        this.sawSign();
        this.tryRestart(a);
        return;
      case 'connection.restarting':
        // Not asked for (or asked by an attempt given up): nothing to do.
        return;
      case 'connection.offer': {
        if (a.offerSent) return;
        try {
          // 5. Before the frame sees it.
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
        if (a !== this.attempt) return;
        a.offerSent = true;
        // Checked above by the strict grammar: the fp_H every restart keeps.
        a.fpH = parseSdpFingerprint(m.sdp);
        this.d.host.post({
          v: 1,
          t: 'offer',
          cid: a.cid,
          sdp: m.sdp,
          ice_servers: a.resp.ice_servers,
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
        // Not after a view's end: Try again stays the user's.
        if (a.retry && !this.closed && a.viewEnd === null) {
          // 10. Once, after RELAY_RETRY_MS; a click meanwhile wins.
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
        this.firstSign = null;
        if (a.opened) this.stopFallback(a);
        return;
      case 'connection.closed': {
        const revoked = m.reason === 'revoked';
        this.endAttempt(revoked ? 'revoked' : 'host');
        if (a.viewEnd !== null) {
          // The view had ended (stream_end): its end stays on screen, and a
          // host's close reconnects nothing; Try again is the user's.
          if (revoked && this.d.guest !== undefined) this.set({ revoked: true });
          return;
        }
        if (revoked && this.d.guest !== undefined) {
          this.endRevoked(a);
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
        });
        // A CP-relayed host close is the one automatic reconnect, capped.
        if (!revoked) await this.connect(true);
        return;
      }
    }
  }

  /** A guest's access ended, as the control plane says (a revoke, or the
   * share gone): no reconnect, and a view says it ended. */
  private endRevoked(a: Attempt | null): void {
    this.set({
      status: 'closed',
      path: null,
      detail: this.words.ended,
      revoked: true,
      ...(a?.view === true ? { viewEnd: a.viewEnd ?? 'ended' } : {}),
    });
  }

  private stopFallback(a: Attempt): void {
    if (a.fallback !== null) clearTimeout(a.fallback);
    a.fallback = null;
  }

  /** 11. The 'auto' attempt was not established and open in time: the relay, once,
   * spending no reconnect. Not while signaling is lost: 9 reconnects then,
   * and not after a view's end. */
  private fallBack(a: Attempt): void {
    a.fallback = null;
    if (a !== this.attempt || this.closed || this.lost !== null || a.viewEnd !== null) return;
    this.relayed = true;
    void this.connect(true, false, true);
  }

  // 17. The ICE restart.

  /** A first sign of a cut: the start bound counts from the earliest. */
  private sawSign(): void {
    const now = Date.now();
    const stale =
      this.firstSign !== null &&
      now - this.firstSign > SIGN_STALE_MS &&
      this.lost === null &&
      this.attempt?.restart == null;
    if (this.firstSign === null || stale) this.firstSign = now;
  }

  /** Whether attempt a may be asked about now. */
  private mayRestart(a: Attempt): boolean {
    const now = Date.now();
    a.restarts = a.restarts.filter((t) => now - t < RESTARTS_WINDOW_MS);
    return (
      a === this.attempt &&
      !this.closed &&
      a.established &&
      a.fpH !== null &&
      a.viewEnd === null &&
      a.restart === null &&
      !a.noRestart &&
      this.signalingOpen &&
      this.firstSign !== null &&
      now - this.firstSign <= RESTART_START_MS &&
      (a.restarts.length === 0 || now - (a.restarts.at(-1) ?? 0) >= RESTART_EVERY_MS) &&
      a.restarts.length < RESTARTS_MAX
    );
  }

  /** Asks for a restart of a, if it may be asked about; whether it was. */
  private tryRestart(a: Attempt, soft = false): boolean {
    if (!this.mayRestart(a)) return false;
    a.restarts.push(Date.now());
    const r: Restart = {
      phase: 'asking',
      soft,
      timer: setTimeout(() => this.restartFailed(a, r), RESTART_ACCEPT_MS),
      servers: [],
      offerSent: false,
      answered: false,
    };
    a.restart = r;
    // A soft ask says nothing until the CP takes it.
    if (!soft) this.set({ reconnecting: true });
    // A send that fails leaves the deadline to decide.
    this.d.signaling.send({ type: 'connection.restart', cid: a.cid }).catch(() => {});
    return true;
  }

  /** The restart's own messages; whether m was one. */
  private async onRestartSignal(a: Attempt, r: Restart, m: CidMessage): Promise<boolean> {
    switch (m.type) {
      case 'connection.restarting': {
        if (r.phase !== 'asking') return true;
        clearTimeout(r.timer);
        r.phase = 'restarting';
        r.soft = false; // taken: the connection is in a restart now
        this.set({ reconnecting: true });
        r.servers = m.ice_servers;
        r.timer = setTimeout(() => this.restartFailed(a, r), RESTART_TIMEOUT_MS);
        // A round of its own: one offer, one answer, MAX_ICE each way.
        a.iceIn = 0;
        a.iceOut = 0;
        a.queued = [];
        return true;
      }
      case 'connection.offer': {
        if (r.phase !== 'restarting' || r.offerSent) return true;
        // HP again, over this permit, and the first offer's fp_H.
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
        if (r.phase !== 'restarting') return false; // the last round's, as before
        if (++a.iceIn > MAX_ICE) return true;
        if (r.offerSent) this.d.host.post({ v: 1, t: 'ice', cid: a.cid, candidate: m.candidate });
        else a.queued.push(m.candidate);
        return true;
      case 'connection.error':
        // Refused (uniformly: another tab's, a lapsed one, an engine below
        // the restart's version, the budget), or the host refused it.
        this.restartFailed(a, r);
        return true;
      case 'connection.established':
        if (r.phase !== 'restarting') return true;
        clearTimeout(r.timer);
        a.restart = null;
        this.firstSign = null;
        if (a.opened) this.stopFallback(a);
        // The connection is the CP's again on this socket: no wait of 9.
        this.stopWaiting();
        this.set({
          status: 'open',
          reconnecting: undefined,
          detail: this.relayed ? 'No direct path; relayed.' : relayNote(a, this.d.guest !== undefined),
        });
        return true;
      default:
        return false; // closed: as ever
    }
  }

  /** 5 and 17: what an offer of attempt a is checked against. */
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

  /** The frame's answer to the restart's offer, once, and only with the
   * certificate the permit names (fp_b), as on the first round (6). */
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

  /** A restart refused, or late: never asked again for this attempt, which
   * the full reconnect of 8/9 replaces, naming it (14). */
  private restartFailed(a: Attempt, r: Restart): void {
    if (a.restart !== r) return;
    clearTimeout(r.timer);
    a.restart = null;
    if (r.soft) {
      // (b), never taken: nothing changes (an engine that cannot restart,
      // or a socket that did not answer, which its own close will show).
      return;
    }
    a.noRestart = true;
    a.givenUp = true;
    if (a !== this.attempt || this.closed) return;
    this.abandoned = a.cid;
    this.set({ reconnecting: undefined });
    const l = this.lost;
    if (l !== null) {
      // 9 as before: the machine list first, then the reconnect.
      this.recheckIn(Math.random() * OPEN_JITTER_MS);
      return;
    }
    if (this.d.limiter.left(this.d.resource.ref.id) === 0) {
      // Over the cap: the attempt given up ends here, as limited.
      this.endAttempt('error');
      this.set({ status: 'limited', path: null, detail: 'Too many reconnects; try again in a few minutes.' });
      return;
    }
    void this.connect(true);
  }

  /** 17 (b): the browser is online again. */
  private onOnline(): void {
    this.sawSign();
    const a = this.attempt;
    // On the socket the page has: a closed one asks when it reopens (a).
    if (a === null || this.lost !== null) return;
    this.tryRestart(a, true);
  }

  // 9. Signaling lost.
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
      // The view has ended: nothing to keep and nothing to reconnect. Its
      // end stays on screen.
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

  /** Starts the wait of 9: rechecks until signaling and the machine are
   * back, ended by a lease at the latest. */
  private startWaiting(detail: string): void {
    // The lease bound is its own timer: no check, however slow, holds it up.
    this.lost = {
      deadline: setTimeout(() => this.waitExpired(), LOST_MAX_MS),
      wait: RECHECK_MS,
      timer: null,
      busy: false,
    };
    this.set(this.attempt === null ? { status: 'connecting', path: null, detail } : { detail });
  }

  private onSignalingOpen(): void {
    this.signalingOpen = true;
    // 17 (a): a socket opened after a close takes an established connection
    // back by a restart, when it still may; else 9 as before.
    const a = this.attempt;
    if (this.lost !== null && a !== null && this.tryRestart(a)) return;
    this.recheckIn(Math.random() * OPEN_JITTER_MS);
  }

  private waitExpired(): void {
    if (this.lost === null || this.closed) return;
    this.endAttempt('error');
    this.set({ status: 'closed', path: null, detail: 'Signaling or the machine did not come back in time.' });
  }

  /** The next check, after the current wait, which then doubles. */
  private recheckLater(): void {
    const l = this.lost;
    if (l === null) return;
    this.recheckIn(l.wait * (0.8 + 0.4 * Math.random()));
    l.wait = Math.min(l.wait * 2, RECHECK_MAX_MS);
  }

  /** The next check in ms, replacing the one scheduled; none while one is
   * in flight (it reads the state after its request). */
  private recheckIn(ms: number): void {
    const l = this.lost;
    if (l === null || l.busy) return;
    if (l.timer !== null) clearTimeout(l.timer);
    l.timer = setTimeout(() => void this.recheck(), ms);
  }

  /** Watches the kept connection, and reconnects once signaling is open
   * and the machine online; the reconnect is spent only then. */
  private async recheck(): Promise<void> {
    const l = this.lost;
    if (l === null || this.closed || l.busy) return;
    if (this.snap.viewEnd !== undefined) {
      // A view that ended is not brought back by signaling's return (its
      // attempt is gone already: this is defence in depth).
      this.stopWaiting();
      return;
    }
    l.timer = null;
    if (this.attempt?.restart != null) {
      // 17: a restart in flight decides first; its failure checks again.
      this.recheckLater();
      return;
    }
    l.busy = true;
    let machine: Pick<MachineSummary, 'status' | 'online'> | undefined;
    try {
      machine =
        this.d.guest === undefined
          ? (await machineList(this.d.api)).machines.find((m) => m.machine_id === this.d.machineId)
          : await guestCheck(this.d.api, this.d.guest.shareId);
    } catch (e) {
      l.busy = false;
      if (this.lost !== l || this.closed) return;
      // Signed out, or signed in as someone else (user_mismatch, which the
      // API has already turned into the page's end): never "revoked".
      if (e instanceof ProblemError && e.problem.code === 'unauthenticated') this.endSignedOut();
      else if (e instanceof ProblemError && e.problem.code === 'user_mismatch') this.endForeign();
      else this.recheckLater(); // the CP is still down, or did not answer in time
      return;
    }
    l.busy = false;
    if (this.lost !== l || this.closed) return;
    if (machine?.status === 'active' && this.attempt?.restart != null) {
      // 17: asked while the list was read; the restart decides first.
      this.recheckLater();
      return;
    }
    if (machine?.status !== 'active') {
      const a = this.attempt;
      this.endAttempt('revoked');
      if (this.d.guest !== undefined) this.endRevoked(a);
      else this.set({ status: 'closed', path: null, detail: 'Access was revoked.' });
      return;
    }
    // A kept connection needs the signaling socket back; after a refused
    // reconnect there is none to keep, and the reconnect opens a socket.
    if (!machine.online || (this.attempt !== null && !this.signalingOpen)) {
      this.recheckLater();
      return;
    }
    if (this.d.limiter.left(this.d.resource.ref.id) === 0) {
      // Over the cap there is no reconnect, but the checks go on: the
      // connection still ends at the first one that finds the session or
      // the machine gone, and with the lease at the latest.
      this.set({ detail: 'Signaling lost; over the reconnect limit, this connection ends with its lease.' });
      this.recheckLater();
      return;
    }
    l.busy = true;
    await this.connect(true, true);
    if (this.lost === l && l.busy) {
      l.busy = false; // refused by the cap after all: keep watching
      this.recheckLater();
    }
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

  /** The session is another user's (user_mismatch, 4003): this page's
   * sign-in has ended, and nothing is tried again. */
  private endForeign(): void {
    this.endAttempt('signout');
    this.set({ status: 'closed', path: null, detail: 'Signed in as someone else.' });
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
        // Only while awaited, after D's own decision.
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
          // 6. The answer must be made with the certificate the permit names.
          void this.d.signaling.send({
            type: 'connection.client_error',
            cid: a.cid,
            code: 'answer_fingerprint_mismatch',
          });
          this.endAttempt('error');
          this.set({ status: 'failed', detail: 'The frame answered with another certificate.' });
          return;
        }
        void this.d.signaling.send({ type: 'connection.answer', cid: a.cid, sdp: m.sdp });
        return;
      }
      case 'ice': {
        const a = this.attempt;
        // In a restart, only once its answer went (17).
        const answered = a?.restart != null ? a.restart.answered : a?.answered === true;
        if (a === null || m.cid !== a.cid || a.givenUp || !answered || ++a.iceOut > MAX_ICE) return;
        sawCandidate(a, 'local', m.candidate);
        void this.d.signaling.send({ type: 'connection.ice', cid: a.cid, candidate: m.candidate });
        return;
      }
      case 'state': {
        const a = this.attempt;
        // After a view's end, its end is what the tab shows.
        if (a === null || m.cid !== a.cid || a.viewEnd !== null) return;
        // Display only: never a reconnect, nor a restart (17).
        if (m.s === 'disconnected') {
          // 17. A hint: the connection shows it is reconnecting, and a
          // heartbeat finds a dead socket sooner (whose reopening asks).
          // It moves no deadline of D's (firstSign), and holds the status
          // HINT_MAX_MS at most.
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
          // 11: open, during a restart too (one may begin before the
          // frame's first open, which it never says again).
          a.opened = true;
          if (a.established) this.stopFallback(a);
        }
        // A soft ask the CP has not taken is no restart yet.
        const restarting = a.restart !== null && !(a.restart.soft && a.restart.phase === 'asking');
        if (m.s === 'open' && restarting) {
          // The path is back; the restart is done only when the CP says.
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
          // 11 will try the relay; the frame's word does not hasten it.
          this.set({
            status: 'connecting',
            path: null,
            detail: 'No direct path yet; the relay is tried next.',
          });
        } else {
          const failed = noPath(a) ? NO_PATH : 'The connection failed.';
          this.set({
            status: m.s,
            path: null,
            reconnecting: undefined,
            detail:
              m.s === 'failed'
                ? `${failed} ${relayNote(a, this.d.guest !== undefined)}`.trim()
                : relayNote(a, this.d.guest !== undefined),
          });
        }
        return;
      }
      case 'view_size': {
        // Display only: two numbers for the tab's
        // header, from this attempt's view frame. Nothing is sent, asked or
        // reconnected for it.
        const a = this.attempt;
        if (a === null || m.cid !== a.cid || !a.view || a.viewEnd !== null) return;
        if (!isCells(m.cols) || !isCells(m.rows)) return;
        const was = this.snap.viewSize;
        if (was !== undefined && was.cols === m.cols && was.rows === m.rows) return;
        this.set({ viewSize: { cols: m.cols, rows: m.rows } });
        return;
      }
      case 'stream_end': {
        // Once per attempt: the view's end, in the dashboard's own words.
        // The attempt ends here, locally: the frame is told to close its
        // connection (the one message), the cid's signaling subscription
        // goes, and so does any wait of 9. Nothing goes to the engine or the
        // control plane, and nothing reconnects: no relay fallback (11), no
        // recheck, no retry of 10. Try again is the user's.
        const a = this.attempt;
        if (a === null || m.cid !== a.cid || !a.view || a.viewEnd !== null) return;
        if (m.reason !== 'refused' && m.reason !== 'ended') return;
        a.viewEnd = m.reason;
        // Defence in depth: endAttempt clears it too.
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
      case 'content':
        // Display only (an app's): the hint over its pane, and nothing else.
        // App script shares the connection frame's realm and can send this
        // at will, so no reload, reconnect, permit or count ever follows it:
        // Reload is the user's (reloadFrame).
        if (this.d.resource.ref.kind === 'app' && this.initPosted && !this.closed) this.contentSaid(m.s);
        return;
      case 'copy_ask':
        // A question only: the frame cannot grant itself anything. Shown in
        // the dashboard's own chrome (CopyAsk), where only the user answers.
        if (this.d.resource.ref.kind === 'terminal' && this.initPosted && !this.closed)
          this.d.copy?.ask(this);
        return;
      case 'copy_supported':
        // The engine carries this machine's program copies: its page shows
        // the setting. Nothing is granted.
        if (this.d.resource.ref.kind === 'terminal' && this.initPosted && !this.closed)
          this.d.copy?.supported(this.d.machineId);
        return;
      default:
        return;
    }
  }

  /** The frame's content state, kept for display (one of three words). */
  private contentSaid(word: 'loading' | 'loaded' | 'failed'): void {
    if (word !== 'loading' && word !== 'loaded' && word !== 'failed') return;
    if (this.snap.content === word) return;
    this.set({ content: word });
  }

  /**
   * The user's Reload of an app whose frame has not shown a document (the
   * pane's hint): the frame is loaded again and connected anew, counted by
   * the reconnect limiter as a reconnect is. Only ever a click: no frame
   * message calls this. The frame comes back in a new element (FrameHost
   * reload), so the `ready` awaited is the new document's: the outgoing one's
   * fails the source check. An app's own tab comes back at its root: the
   * first path goes with the first init only.
   */
  async reloadFrame(): Promise<void> {
    // Not before init, nor while a prepare is awaited (2): its fp belongs to
    // the frame being replaced.
    if (this.closed || !this.initPosted || this.prepared !== null) return;
    // Over the cap (another tab took the last one: the button is disabled
    // at 0): nothing, and the connection as it was, which may be live.
    if (!this.d.limiter.take(this.d.resource.ref.id)) return;
    const prev = this.attempt;
    if (prev !== null && !prev.established) this.abandoned = prev.cid;
    this.endAttempt('user');
    const gen = ++this.generation;
    this.relayed = false;
    this.initPosted = false;
    this.ready = false;
    this.set({
      status: 'connecting',
      path: null,
      detail: '',
      content: undefined,
      reauth: undefined,
      viewSize: undefined,
      viewEnd: undefined,
      revoked: undefined,
    });
    let build: string;
    try {
      const loaded = this.waitReady();
      this.d.host.reload();
      build = await loaded;
    } catch (e) {
      if (gen !== this.generation || this.closed) return;
      this.set({ status: 'failed', detail: e instanceof Error ? e.message : 'The frame did not load.' });
      return;
    }
    if (gen !== this.generation || this.closed) return;
    if (build !== this.d.build) {
      this.set({ status: 'stale', detail: 'The resource runtime is out of date. Reload the page.' });
      return;
    }
    this.d.host.post(this.initMessage());
    this.initPosted = true;
    // Counted above: the connect spends nothing more.
    await this.connect(false);
  }

  private endAttempt(reason: 'user' | 'host' | 'revoked' | 'signout' | 'error', keepWaiting = false): void {
    const a = this.attempt;
    // A prepare in flight stays awaited (2): its fp goes to the next
    // connect, or, by the generation, to nobody.
    if (!keepWaiting) this.stopWaiting(); // the wait (9) belongs to the attempt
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

  /** Ends the connection for good and removes the frame. */
  close(reason: 'user' | 'signout' = 'user'): void {
    this.closed = true;
    if (this.hintTimer !== null) clearTimeout(this.hintTimer);
    this.hintTimer = null;
    this.generation++;
    this.offEvents();
    this.endAttempt(reason);
    this.d.host.unmount();
    this.set({ status: 'closed', path: null });
  }
}

/** Whether the CP handed out a relay (a turn: or turns: URL with a
 * credential): without one, relay only cannot work (11). */
function offersRelay(resp: ConnectionCreateResponse): boolean {
  return resp.ice_servers.some(
    (s) =>
      s.credential !== undefined &&
      s.credential !== '' &&
      s.urls.some((u) => u.startsWith('turn:') || u.startsWith('turns:')),
  );
}

/** Whether an engine takes touch scroll (the terminal stream's tag 5) by its
 * version: true from v0.1.4 on, false before, null when the version cannot
 * tell (the frame then scrolls: a wrong guess is a drag that does nothing,
 * where a wrong note would send the owner to reinstall). An engine that says
 * so in its SYN reply scrolls whatever this says (term.js). */
export function touchScrollByVersion(engineVersion: string | undefined): boolean | null {
  if (parseVersion(engineVersion) === null) return null;
  return newerEngineNeeded('touchScrollback', engineVersion) === null;
}

/** A guest's stand-in for the machine list (9): the share's presence says
 * whether the machine is online; not_found, that the share is gone. */
async function guestCheck(
  api: ConnectionApi,
  shareId: string,
): Promise<Pick<MachineSummary, 'status' | 'online'> | undefined> {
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

/** The permit refusals after which a recovery waits and tries again. */
const WAIT_AGAIN = new Set(['rate_limited', 'unavailable']);

/** The machine list, read at most once per SHARE_MS for all of a page's
 * connections, and failed after CHECK_TIMEOUT_MS: a request that hangs (a
 * half-open TCP connection after a blip) must not stop the checks. */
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
