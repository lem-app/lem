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
 * One resource's connection, driven by the dashboard (ADR-0002 §9,
 * ADR-0003 §5). The dashboard decides; the frame only executes:
 *
 *   1. frame ready (build checked; reloaded once on a mismatch), then init
 *   2. prepare; the frame's fp is accepted only while awaited
 *   3. POST /v1/connections {machine, resource, fp_b, transport} -> permit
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
 *      its lease lapses (ADR-0002 §10, notes L32). No CP, restarted or not,
 *      extends it again: its lease is tied to the socket that opened it, and
 *      a new socket cannot adopt it. So once signaling is open again and the
 *      machine is online, the connection reconnects, within the cap. It ends
 *      at once on 4001 (signed out) or any close that is not reopened, and
 *      when the session or the machine turns out gone; it stops waiting
 *      after a lease (300 s), by when its host has ended it.
 *
 * No frame message requests a permit: step 3 runs only from connect(),
 * which only the user (open, reconnect), a host close and a signaling
 * recovery (9) call.
 */

import {
  bytesEqual,
  decodeBase64Url,
  parseSdpFingerprint,
  verifyOffer,
  ProtocolError,
} from '@lem/runtime/lem-protocol.js';
import { ProblemError, type Api } from '@/api/client';
import type { CidMessage, Signaling } from '@/api/signaling';
import type {
  ConnectionCreateResponse,
  FrameIn,
  FrameInit,
  InventoryItem,
  MachineSummary,
  Transport,
} from '@/api/types';
import type { FrameHostLike } from './frame-host';
import type { ReconnectLimiter } from './reconnect';

export const MAX_ICE = 100;
const FP_TIMEOUT_MS = 10_000;
const READY_TIMEOUT_MS = 15_000;
/** Signaling lost: how long a connection waits for it and its machine (the
 * lease, ADR-0002 §10: its host has ended it by then), and the checks of
 * the machine list meanwhile: 1 s doubling to 8 s, ±20 %, and at once when
 * a socket opens. */
export const LOST_MAX_MS = 300_000;
export const RECHECK_MS = 1_000;
const RECHECK_MAX_MS = 8_000;
/** The signaling close that ends the session (wire catalogue). */
const SESSION_ENDED = 4001;

export type ConnStatus =
  | 'loading'
  | 'connecting'
  | 'open'
  | 'closed'
  | 'failed'
  | 'identity_failed'
  | 'limited'
  | 'stale';

export interface ConnSnapshot {
  status: ConnStatus;
  path: 'direct' | 'relay' | null;
  transport: Transport;
  reconnectsLeft: number;
  detail: string;
}

export interface ConnectionDeps {
  cpOrigin: string;
  build: string;
  userId: string;
  machineId: string;
  resource: InventoryItem;
  api: Api;
  signaling: Signaling;
  host: FrameHostLike;
  limiter: ReconnectLimiter;
  transport?: Transport;
}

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
}

export class ResourceConnection {
  private readonly d: ConnectionDeps;
  private snap: ConnSnapshot;
  private readonly listeners = new Set<() => void>();
  private ready = false;
  private reloaded = false;
  private readyWaiter: ((build: string) => void) | null = null;
  private fpWaiter: ((fp: string) => void) | null = null;
  private attempt: Attempt | null = null;
  private generation = 0;
  private closed = false;
  /** Set while signaling is lost under a live attempt (step 9). */
  private lost: {
    until: number;
    wait: number;
    timer: ReturnType<typeof setTimeout> | null;
    checking: boolean;
  } | null = null;
  private signalingOpen = true;
  private readonly offSignaling: () => void;

  constructor(d: ConnectionDeps) {
    this.d = d;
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
    this.offSignaling = () => {
      offOpen();
      offClose();
    };
  }

  get snapshot(): ConnSnapshot {
    return this.snap;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(p: Partial<ConnSnapshot>): void {
    this.snap = { ...this.snap, ...p, reconnectsLeft: this.d.limiter.left(this.d.resource.ref.id) };
    for (const fn of this.listeners) fn();
  }

  private initMessage(): FrameInit {
    const r = this.d.resource;
    if (r.ref.kind === 'app' && 'upstream' in r) {
      return {
        v: 1,
        t: 'init',
        kind: 'app',
        user_id: this.d.userId,
        machine_id: this.d.machineId,
        resource_id: r.ref.id,
        upstream: { port: r.upstream.port, family: r.upstream.family },
      };
    }
    return {
      v: 1,
      t: 'init',
      kind: 'terminal',
      user_id: this.d.userId,
      machine_id: this.d.machineId,
      resource_id: r.ref.id,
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
        // On a build mismatch the frame is reloaded once (ADR-0003 §5).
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
    await this.connect(false);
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
    await this.connect(true);
  }

  private async connect(isReconnect: boolean): Promise<void> {
    if (this.closed) return;
    const id = this.d.resource.ref.id;
    if (isReconnect && !this.d.limiter.take(id)) {
      this.set({ status: 'limited', detail: 'Too many reconnects; try again in a few minutes.' });
      return;
    }
    this.endAttempt('user');
    const gen = ++this.generation;
    this.set({ status: 'connecting', path: null, detail: '' });
    try {
      // 2. prepare, and the frame's fingerprint, accepted only now.
      const fp = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.fpWaiter = null;
          reject(new Error('the frame made no certificate'));
        }, FP_TIMEOUT_MS);
        this.fpWaiter = (v) => {
          clearTimeout(timer);
          this.fpWaiter = null;
          resolve(v);
        };
        this.d.host.post({ v: 1, t: 'prepare' });
      });
      if (gen !== this.generation || this.closed) return;
      // 3. The permit, bound to that certificate.
      const resp = await this.d.api.createConnection({
        machine_id: this.d.machineId,
        resource: id,
        fp_b: fp,
        transport: this.snap.transport,
      });
      if (gen !== this.generation || this.closed) return;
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
      };
      this.attempt = a;
      a.off = this.d.signaling.onCid(resp.cid, (m) => void this.onSignal(a, m));
      // 4.
      await this.d.signaling.send({ type: 'connection.open', cid: resp.cid });
    } catch (e) {
      if (gen !== this.generation) return;
      this.set({ status: 'failed', detail: e instanceof Error ? e.message : 'Connection failed.' });
    }
  }

  private async onSignal(a: Attempt, m: CidMessage): Promise<void> {
    if (a !== this.attempt) return;
    switch (m.type) {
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
        this.d.host.post({
          v: 1,
          t: 'offer',
          cid: a.cid,
          sdp: m.sdp,
          ice_servers: a.resp.ice_servers,
          transport: this.snap.transport,
        });
        for (const c of a.queued) this.d.host.post({ v: 1, t: 'ice', cid: a.cid, candidate: c });
        a.queued = [];
        return;
      }
      case 'connection.ice':
        if (++a.iceIn > MAX_ICE) return;
        if (a.offerSent) this.d.host.post({ v: 1, t: 'ice', cid: a.cid, candidate: m.candidate });
        else a.queued.push(m.candidate);
        return;
      case 'connection.error':
        this.endAttempt('error');
        this.set({ status: 'failed', detail: 'The machine refused the connection.' });
        return;
      case 'connection.established':
        return;
      case 'connection.closed': {
        const revoked = m.reason === 'revoked';
        this.endAttempt(revoked ? 'revoked' : 'host');
        this.set({
          status: 'closed',
          path: null,
          detail: revoked ? 'Access was revoked.' : 'The connection ended.',
        });
        // A CP-relayed host close is the one automatic reconnect, capped.
        if (!revoked) await this.connect(true);
        return;
      }
    }
  }

  // 9. Signaling lost.
  private onSignalingClose(code: number, reopens: boolean): void {
    this.signalingOpen = false;
    if (this.closed || this.attempt === null) return;
    if (code === SESSION_ENDED) {
      this.endSignedOut();
      return;
    }
    if (!reopens) {
      this.endAttempt('error');
      this.set({ status: 'failed', path: null, detail: 'Signaling closed.' });
      return;
    }
    if (this.lost !== null) return;
    this.lost = { until: Date.now() + LOST_MAX_MS, wait: RECHECK_MS, timer: null, checking: false };
    this.set({ detail: 'Signaling lost; reconnecting once it is back.' });
    this.recheckLater();
  }

  private onSignalingOpen(): void {
    this.signalingOpen = true;
    const l = this.lost;
    if (l === null || l.checking) return; // a check in flight reads signalingOpen after its request
    if (l.timer !== null) clearTimeout(l.timer);
    void this.recheck();
  }

  private recheckLater(): void {
    const l = this.lost;
    if (l === null) return;
    l.timer = setTimeout(() => void this.recheck(), l.wait * (0.8 + 0.4 * Math.random()));
    l.wait = Math.min(l.wait * 2, RECHECK_MAX_MS);
  }

  /** Reconnects once signaling is open and the machine is online; the
   * reconnect is spent only then. */
  private async recheck(): Promise<void> {
    const l = this.lost;
    if (l === null || this.closed) return;
    l.timer = null;
    if (Date.now() >= l.until) {
      this.endAttempt('error');
      this.set({
        status: 'closed',
        path: null,
        detail: 'Signaling or the machine did not come back in time.',
      });
      return;
    }
    l.checking = true;
    let machine: MachineSummary | undefined;
    try {
      machine = (await this.d.api.machines()).machines.find((m) => m.machine_id === this.d.machineId);
    } catch (e) {
      l.checking = false;
      if (this.lost !== l || this.closed) return;
      if (e instanceof ProblemError && e.problem.code === 'unauthenticated') this.endSignedOut();
      else this.recheckLater(); // the CP is still down
      return;
    }
    l.checking = false;
    if (this.lost !== l || this.closed) return;
    if (machine?.status !== 'active') {
      this.endAttempt('revoked');
      this.set({ status: 'closed', path: null, detail: 'Access was revoked.' });
      return;
    }
    if (!machine.online || !this.signalingOpen) {
      this.recheckLater();
      return;
    }
    // Over the cap, the old connection runs on until its lease lapses.
    this.stopWaiting();
    await this.connect(true);
  }

  private stopWaiting(): void {
    if (this.lost !== null && this.lost.timer !== null) clearTimeout(this.lost.timer);
    this.lost = null;
  }

  private endSignedOut(): void {
    this.endAttempt('signout');
    this.set({ status: 'closed', path: null, detail: 'Signed out.' });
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
        // Only while awaited, after D's own decision (ADR-0003 §5).
        this.fpWaiter?.(m.fp_b);
        return;
      case 'answer': {
        const a = this.attempt;
        if (a === null || m.cid !== a.cid || !a.offerSent || a.answered) return;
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
        if (a === null || m.cid !== a.cid || !a.answered || ++a.iceOut > MAX_ICE) return;
        void this.d.signaling.send({ type: 'connection.ice', cid: a.cid, candidate: m.candidate });
        return;
      }
      case 'state': {
        const a = this.attempt;
        if (a === null || m.cid !== a.cid) return;
        // Display only: never a reconnect.
        if (m.s === 'open') this.set({ status: 'open', path: m.path ?? null, detail: '' });
        else this.set({ status: m.s, path: null, detail: m.s === 'failed' ? 'The connection failed.' : '' });
        return;
      }
      default:
        return;
    }
  }

  private endAttempt(reason: 'user' | 'host' | 'revoked' | 'signout' | 'error'): void {
    const a = this.attempt;
    this.fpWaiter = null;
    this.stopWaiting(); // the wait (9) belongs to the attempt
    if (a === null) return;
    this.attempt = null;
    a.off();
    this.d.host.post({ v: 1, t: 'close', cid: a.cid, reason });
  }

  /** Ends the connection for good and removes the frame. */
  close(reason: 'user' | 'signout' = 'user'): void {
    this.closed = true;
    this.generation++;
    this.offSignaling();
    this.endAttempt(reason);
    this.d.host.unmount();
    this.set({ status: 'closed', path: null });
  }
}
