// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Keeps what the account's machines and workspaces are called, and the layout, in the two documents that
// the control plane stores sealed (names.ts), and gives them to the rest of the page as if they had come
// readable. The first browser that a machine gives its secret to seals what was readable until then. From
// there on nothing readable is written: a browser that cannot open the documents shows placeholders and
// writes nothing.

import { bytesEqual, decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { ProblemError, type Api, type SealedPut, type WorkspacePut } from '@/api/client';
import { isLimited, OPERATION_TEXT, TURN_MS, type HeldSecret } from '@/api/operations';
import type {
  LinkClaim,
  MachineSummary,
  SealedPutRequest,
  SealedResponse,
  ShareItem,
  WorkspaceResponse,
  WorkspaceState,
} from '@/api/types';
import { REFOCUS_MS } from '@/lib/inventory';
import { freeName, isTaken } from '@/lib/names';
import { VERIFY_FIRST } from '@/lock/stop';
import type { AccountStore } from './names-store';
import {
  addWrap,
  MAX_WRAPS,
  newAccountKey,
  openNames,
  openWorkspace,
  placeholder,
  sealNames,
  sealWorkspace,
  standing,
  storedGeneration,
  unlock,
  wrapOpens,
  wrapRefs,
  type Account,
  type DocKind,
  type HeldAccount,
  type HeldMachine,
  type MachineNames,
  type SealedDoc,
} from './names';
import { ASK_AGAIN_MAX_MS, ASK_AGAIN_MS } from './open-names';

// Added to a sealed layout's revision, so that it never equals one of the readable layout's: whoever read
// that one has not read this one.
export const SEALED_FROM = 2 ** 40;
// What a machine is called to the control plane while its name is not for it: as one whose own name shows
// nothing (link.ts aliasOf).
export const NO_ALIAS = 'machine';
const TRIES = 3;

export interface SealedDeps {
  account: Account;
  // me.sealed_names. A browser that holds the account's key goes on without it, or leaving it out would be
  // all it takes to be sent everything readable again.
  asked: boolean;
  store: Pick<AccountStore, 'load' | 'keep' | 'dropAccount'>;
  api: Pick<Api, 'workspace' | 'putWorkspace'> & {
    sealed(): Promise<SealedResponse>;
    putSealed(req: SealedPutRequest): Promise<SealedPut>;
  };
  // What a machine gave this page already, and asking it.
  had: (machineId: string) => HeldSecret | null;
  secret: (machineId: string) => Promise<HeldSecret>;
  // Resolves once the page may ask by itself.
  room: () => Promise<void>;
  // Lock's word (keeper.ts mayOpen, mayHold and holdsNothing).
  mayOpen: (machineId: string) => boolean;
  mayHold: (machineId: string) => boolean;
  holdsNothing: (machineId: string) => boolean;
  lockOpen: () => boolean;
  // Or it cannot be told yet.
  lockKnown: () => boolean;
  // Which it is and its epoch, on the word of a machine that was vouched for, given on this visit.
  lockNow: () => Uint8Array | null;
  // Whether any of them says now that there is a lock, for a browser that knows none.
  locked: (machines: readonly MachineSummary[]) => Promise<boolean>;
  now?: () => number;
}

interface Doc {
  revision: number;
  blob: Uint8Array;
}

// under: the lock that its secret was asked for under, null where it could not vouch, undefined without Lock.
type Met = HeldMachine & { under: Uint8Array | null | undefined };

interface Stored {
  wraps: Uint8Array;
  names: Doc;
  workspace: Doc | null;
}

const doc = (d: { revision: number; sealed: string }): Doc => ({
  revision: d.revision,
  blob: decodeBase64Url(d.sealed),
});

export class SealedAccount {
  private readonly d: SealedDeps;
  private readonly ready: Promise<void>;
  private on: boolean | null = null;
  private over = false;
  private held: HeldAccount | null = null;
  // As the control plane gave it last: null for nothing, undefined before it was read.
  private stored: Stored | null | undefined;
  // That something is sealed. The control plane saying later that nothing is does not undo it.
  private wasSealed = false;
  private lastRead = 0;
  // What `stored` says opened here. names and layout stay as they were last known when a later one does not.
  private open = false;
  private names = new Map<string, MachineNames>();
  private layout: { revision: number; state: WorkspaceState } | null = null;
  private listed: readonly MachineSummary[] = [];
  // Of machines added here, until `names` has them.
  private readonly typed = new Map<string, string>();
  // Machines whose wrap in the stored set did not open.
  private readonly tried = new Set<string>();
  private removed = false;
  // Removed here, whatever a list says of them.
  private readonly gone = new Set<string>();
  private readonly rests = new Map<string, { until: number; pause: number }>();
  private readonly offline = new Set<string>();
  private reaching = false;
  private again = false;
  // What the listeners were last told of, or need not be.
  private told: string | null = null;
  private tail: Promise<void> | null = null;
  private ahead: { basis: Uint8Array | null; text: string; doc: SealedDoc } | null = null;
  private wanted: WorkspaceState | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(d: SealedDeps) {
    this.d = d;
    this.ready = d.store.load().then((held) => {
      this.held = held;
      this.removed = held?.removed === true;
      this.wasSealed = held !== null;
      this.on = d.asked || held !== null;
    });
  }

  // Told when the machines are called something else, or the layout can be read now.
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  end(): void {
    this.over = true;
  }

  // This browser may keep nothing of the account's any more. False where some of it may still be there.
  drop(): Promise<boolean> {
    const forget = () => {
      this.held = null;
      this.stored = undefined;
      this.lastRead = 0;
      this.open = false;
      this.names = new Map();
      this.layout = null;
      this.ahead = null;
    };
    forget();
    void this.turn(async () => {
      await this.ready;
      forget();
    });
    return this.d.store.dropAccount();
  }

  async machines(list: MachineSummary[]): Promise<MachineSummary[]> {
    await this.ready;
    if (this.on !== true) return list;
    this.listed = list;
    for (const m of list) {
      if (!m.online) this.offline.add(m.machine_id);
      else if (this.offline.delete(m.machine_id)) this.rests.delete(m.machine_id);
    }
    if (this.now() - this.lastRead >= REFOCUS_MS) await this.turn(() => this.read()).catch(() => {});
    void this.reach();
    return list.map((m) => ({ ...m, alias: this.nameOf(m.machine_id, m.alias) }));
  }

  share(s: ShareItem): ShareItem {
    if (this.on !== true || s.owner_id !== this.d.account.id) return s;
    return { ...s, machine_alias: this.nameOf(s.machine_id, s.machine_alias) };
  }

  async rename(machineId: string, name: string, readable: () => Promise<void>): Promise<void> {
    await this.ready;
    if (this.on !== true) return readable();
    await this.turn(async () => {
      await this.read();
      if (this.none()) return readable();
      if (!this.sure() && this.d.mayOpen(machineId) && !this.d.mayHold(machineId))
        throw new Error(VERIFY_FIRST);
      await this.write((ms) => {
        const others = [...ms.values()].filter((m) => m.machineId !== machineId && this.stands(m.machineId));
        if (
          isTaken(
            name,
            others.map((m) => m.name),
          )
        )
          throw new ProblemError(ALIAS_TAKEN);
        ms.set(machineId, this.entry(machineId, name));
      });
      this.typed.delete(machineId);
    });
  }

  // Adds a machine under a name that the control plane is not told.
  async claim(name: string, claim: (alias: string) => Promise<LinkClaim>): Promise<LinkClaim> {
    await this.ready;
    if (this.on !== true) return claim(name);
    const c = await claim(NO_ALIAS);
    const taken = this.listed
      .filter((m) => m.status === 'active' && m.machine_id !== c.machine_id)
      .map((m) => this.nameOf(m.machine_id, m.alias));
    const alias = freeName(name, taken);
    this.typed.set(c.machine_id, alias);
    return { ...c, alias };
  }

  // It knew the key until now.
  revoked(machineId: string): void {
    this.gone.add(machineId);
    this.removed = true;
    void this.turn(async () => {
      if (this.held !== null) await this.keep({ ...this.held, removed: true });
    });
    void this.reach();
  }

  // The layout, for WorkspaceSync.

  async workspace(): Promise<WorkspaceResponse> {
    if (this.on === null) await this.ready;
    if (this.on !== true) return this.d.api.workspace();
    return this.turn(async () => {
      await this.read();
      if (this.none()) return this.d.api.workspace();
      if (!this.open || this.layout === null) throw new Error(OPERATION_TEXT.notSent);
      const { revision, state } = this.layout;
      return { user_id: this.d.account.id, revision: SEALED_FROM + revision, state };
    });
  }

  // Sent before this returns when `prepare` had the time to seal it, so that it can outlive the page.
  putWorkspace(userId: string, revision: number, state: WorkspaceState): Promise<WorkspacePut> {
    if (this.on !== true) return this.d.api.putWorkspace(userId, revision, state);
    return this.turn(() => this.putLayout(userId, revision, state));
  }

  prepare(state: WorkspaceState): void {
    if (!this.open) return;
    const queued = this.wanted !== null;
    this.wanted = state;
    if (queued) return;
    void this.turn(async () => {
      const next = this.wanted;
      this.wanted = null;
      if (next !== null) this.ahead = await this.sealLayout(next);
    }).catch(() => {});
  }

  private async sealLayout(state: WorkspaceState) {
    const { held, stored } = this;
    if (!this.open || !this.sure() || held === null || stored === null || stored === undefined) return null;
    const basis = stored.workspace?.blob ?? null;
    const sealed = await sealWorkspace(held, stored.wraps, basis, state);
    return sealed === null ? null : { basis, text: JSON.stringify(state), doc: sealed };
  }

  private async putLayout(userId: string, revision: number, state: WorkspaceState): Promise<WorkspacePut> {
    if (!this.open) {
      await this.read();
      if (this.none()) return this.d.api.putWorkspace(userId, revision, state);
    }
    const stored = this.stored;
    if (!this.open || stored === null || stored === undefined) throw new Error(OPERATION_TEXT.notSent);
    const basis = stored.workspace?.blob ?? null;
    if (revision !== SEALED_FROM + (stored.workspace?.revision ?? 0)) return this.layoutNow();
    const ready = this.ahead;
    this.ahead = null;
    const sealed =
      ready !== null && ready.basis === basis && ready.text === JSON.stringify(state)
        ? ready
        : await this.sealLayout(state);
    if (sealed === null) throw new Error(OPERATION_TEXT.notSent);
    const { blob, held } = sealed.doc;
    const r = await this.d.api.putSealed({
      user_id: userId,
      workspace: { revision: revision - SEALED_FROM, sealed: encodeBase64Url(blob) },
    });
    if (r.kind === 'conflict') {
      await this.take(r.now);
      return this.layoutNow();
    }
    this.stored = { ...stored, workspace: { revision: r.workspace, blob } };
    this.layout = { revision: r.workspace, state };
    await this.saw('workspace', held);
    return { kind: 'stored', revision: SEALED_FROM + r.workspace };
  }

  private layoutNow(): WorkspacePut {
    if (!this.open || this.layout === null) throw new Error(OPERATION_TEXT.notSent);
    const { revision, state } = this.layout;
    return { kind: 'conflict', userId: this.d.account.id, revision: SEALED_FROM + revision, state };
  }

  // Whether to write under the key held here. With Lock on, one that came through a machine that nobody
  // vouched for may be of somebody who only signed in, and a wrap added since may be for their machine: it
  // is read with, and no more, until one that was vouched for opens this very set, under this very lock. Nor
  // is anything written that a machine which is to lose the key could read.
  private sure(): boolean {
    const vouched = this.held?.vouched;
    if (!this.d.lockKnown()) return vouched !== 'nobody';
    const lock = this.d.lockNow();
    if (typeof vouched !== 'object' || lock === null || this.spent()) return false;
    return bytesEqual(vouched.lock, lock) && bytesEqual(vouched.wraps, this.stored?.wraps ?? NONE);
  }

  private under(machineId: string): Met['under'] {
    if (!this.d.lockKnown()) return undefined;
    return this.d.mayHold(machineId) ? this.d.lockNow() : null;
  }

  private gives(machineId: string): boolean {
    return this.d.mayHold(machineId) && this.under(machineId) !== null;
  }

  // What it is worth here that this machine opened the set. The control plane says when an answer comes, so
  // it counts for the lock there was when it was asked for.
  private vouch({ under }: Met, wraps: Uint8Array): HeldAccount['vouched'] {
    if (!this.d.lockKnown()) return undefined;
    return under instanceof Uint8Array ? { wraps, lock: under } : 'nobody';
  }

  // Its secret may be one from before the lock there is now.
  private isLate({ machineId, under }: Met): boolean {
    const now = this.under(machineId);
    return under instanceof Uint8Array && now instanceof Uint8Array ? !bytesEqual(under, now) : under !== now;
  }

  // One at a time, and at once when nothing else is under way.
  private turn<T>(run: () => Promise<T>): Promise<T> {
    const p = this.tail === null ? run() : this.tail.then(run);
    const over = () => {
      if (this.tail === tail) this.tail = null;
    };
    const tail: Promise<void> = p.then(over, over);
    this.tail = tail;
    return p;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  // Nothing is sealed yet.
  private none(): boolean {
    return this.stored === null && !this.wasSealed;
  }

  private stands = (machineId: string): boolean =>
    this.listed.some((m) => m.machine_id === machineId && m.status === 'active');

  private nameOf(machineId: string, alias: string): string;
  private nameOf(machineId: string, alias: string | undefined): string | undefined;
  private nameOf(machineId: string, alias: string | undefined): string | undefined {
    const known = this.typed.get(machineId) ?? this.names.get(machineId)?.name;
    if (known !== undefined) return known;
    return this.open || this.none() ? alias : placeholder('machine', machineId);
  }

  private entry(machineId: string, name: string): MachineNames {
    const was = this.names.get(machineId);
    const keyVersion = this.listed.find((m) => m.machine_id === machineId)?.key_version ?? 1;
    return was === undefined
      ? { machineId, keyVersion, epoch: 0, nameKey: null, pub: null, name }
      : { ...was, name };
  }

  private async read(): Promise<void> {
    const r = await this.d.api.sealed();
    this.lastRead = this.now();
    await this.take(r);
  }

  private async take(r: SealedResponse): Promise<void> {
    if (r.user_id !== this.d.account.id) throw new Error('sealed documents of another user');
    const was = this.stored;
    this.stored =
      r.names === undefined || r.wraps === undefined
        ? null
        : {
            wraps: decodeBase64Url(r.wraps),
            names: doc(r.names),
            workspace: r.workspace === undefined ? null : doc(r.workspace),
          };
    if (this.stored !== null) this.wasSealed = true;
    if (this.stored === null || encodeBase64Url(this.stored.wraps) !== encodeBase64Url(was?.wraps ?? NONE))
      this.tried.clear();
    await this.openStored(this.held);
    // Another tab may have the key of a set this one has not met.
    if (!this.open && this.stored !== null) await this.openStored(await this.d.store.load());
  }

  private async openStored(held: HeldAccount | null): Promise<void> {
    this.open = false;
    const s = this.stored;
    if (held === null || s === null || s === undefined || standing(held, s.wraps) !== 'current') return;
    // The two are first written together, so one without the other is not what a browser stored.
    if (s.workspace === null) return;
    const names = await openNames(held, s.names.blob);
    if (names === null) return;
    const layout = await openWorkspace(names.held, s.workspace.blob);
    if (layout === null) return;
    const now = { ...layout.held, removed: this.removed };
    this.names = new Map(names.value.map((m) => [m.machineId, m]));
    this.layout = { revision: s.workspace.revision, state: layout.value };
    this.open = true;
    const same = (k: DocKind) => held.seen[k]?.version === now.seen[k]?.version;
    const news = this.held?.id !== held.id || !same('names') || !same('workspace') || now.removed;
    this.held = now;
    if (news) await this.d.store.keep(now);
  }

  private async saw(kind: DocKind, by: HeldAccount): Promise<void> {
    if (this.held === null) return;
    await this.keep({ ...this.held, seen: { ...this.held.seen, [kind]: by.seen[kind] } });
  }

  private async keep(held: HeldAccount): Promise<void> {
    this.held = held;
    await this.d.store.keep(held);
  }

  // Under a turn. change: on what `names` holds now, once more for each other browser that came first.
  private async write(
    change: (ms: Map<string, MachineNames>) => void,
    wrapped: (held: HeldAccount, wraps: Uint8Array) => Promise<Uint8Array | null> = async (_, w) => w,
  ): Promise<void> {
    for (let i = 0; i < TRIES; i++) {
      const { stored, held } = this;
      if (!this.open || !this.sure() || held === null || stored === null || stored === undefined) break;
      const lock = this.d.lockKnown() ? this.d.lockNow() : null;
      const ms = new Map(this.names);
      change(ms);
      const wraps = await wrapped(held, stored.wraps);
      const next = await sealNames(held, stored.wraps, stored.names.blob, [...ms.values()]);
      if (wraps === null || next === null) break;
      const r = await this.d.api.putSealed({
        user_id: this.d.account.id,
        names: { revision: stored.names.revision, sealed: encodeBase64Url(next.blob) },
        wraps: encodeBase64Url(wraps),
      });
      if (r.kind === 'conflict') {
        await this.take(r.now);
        continue;
      }
      this.stored = { ...stored, wraps, names: { revision: r.names, blob: next.blob } };
      this.names = ms;
      if (lock !== null && this.held !== null) this.held = { ...this.held, vouched: { wraps, lock } };
      await this.saw('names', next.held);
      return;
    }
    throw new Error(OPERATION_TEXT.notSent);
  }

  // Asks machines for what is missing: the key itself, or a wrap for one that has none. Never throws.
  reach = async (): Promise<void> => {
    if (this.on !== true || this.over) return;
    if (this.reaching) {
      this.again = true;
      return;
    }
    this.reaching = true;
    this.told ??= this.shown();
    try {
      do {
        this.again = false;
        await this.turn(() => this.adopt()).catch(() => {});
        for (const m of this.listed) if (!this.over) await this.meet(m);
        await this.turn(() => this.adopt()).catch(() => {});
      } while (this.again && !this.over);
    } finally {
      this.reaching = false;
    }
    const shown = this.shown();
    if (this.over || this.told === shown) return;
    this.told = shown;
    for (const fn of this.listeners) fn();
  };

  private shown(): string {
    return JSON.stringify([
      this.open,
      this.sure(),
      ...this.listed.map((m) => this.nameOf(m.machine_id, m.alias)),
    ]);
  }

  // Machines that `names` does not have yet: added elsewhere, or here before it could be opened.
  private async adopt(): Promise<void> {
    if (!this.open || !this.sure()) return;
    const missing = this.listed.filter(({ machine_id: id }) => !this.names.has(id) || this.typed.has(id));
    if (missing.length === 0) return;
    const names = missing.map((m) => [m.machine_id, this.nameOf(m.machine_id, m.alias)] as const);
    await this.write((ms) => {
      for (const [id, name] of names) if (!ms.has(id) || this.typed.has(id)) ms.set(id, this.entry(id, name));
    });
    for (const [id] of names) this.typed.delete(id);
  }

  private refs() {
    const s = this.stored;
    return s === null || s === undefined ? [] : wrapRefs(s.wraps);
  }

  // Someone who may open the documents no more still could: the key is replaced as soon as a machine that
  // may hold the next one is there.
  private spent(): boolean {
    return this.removed || this.refs().some((r) => this.d.holdsNothing(r.machineId));
  }

  // No machine there is opens the stored set, and this browser cannot either.
  private lost(): boolean {
    const s = this.stored;
    if (this.open || s === null || s === undefined || storedGeneration(s.wraps) === null) return false;
    if (this.held !== null && standing(this.held, s.wraps) !== 'replaced') return false;
    return this.refs().every(
      (r) => !this.stands(r.machineId) || this.tried.has(r.machineId) || !this.opensBy(r.machineId),
    );
  }

  // Not for a key that was vouched for: another machine's word does not take its place.
  private opensBy(machineId: string): boolean {
    const vouched = typeof this.held?.vouched === 'object';
    return !this.d.lockKnown() || !vouched || this.d.mayHold(machineId);
  }

  private wants(m: MachineSummary): boolean {
    const id = m.machine_id;
    const gives = this.gives(id);
    if (this.none()) return gives;
    if (this.stored === null || this.stored === undefined) return false;
    const refs = this.refs();
    const ref = refs.find((r) => r.machineId === id);
    if (!this.open && ref !== undefined && !this.tried.has(id) && this.opensBy(id)) return true;
    if (!gives) return false;
    if (!this.open) return this.lost();
    if (this.spent() || !this.sure()) return true;
    if (ref === undefined) return refs.length < MAX_WRAPS;
    return m.key_version > ref.keyVersion || (this.d.had(id)?.epoch ?? 0) > ref.epoch;
  }

  private async meet(m: MachineSummary): Promise<void> {
    const id = m.machine_id;
    // Lock may have changed at each step.
    const may = () => !this.over && this.d.mayOpen(id);
    if (m.status !== 'active' || !m.online || this.gone.has(id) || !this.wants(m) || !may()) return;
    if (this.now() < (this.rests.get(id)?.until ?? 0)) return;
    const under = this.under(id);
    try {
      let s = this.d.had(id);
      if (s === null) {
        await this.d.room();
        if (!may()) return;
        s = await this.d.secret(id);
      }
      if (!this.d.lockKnown() && (await this.d.locked(this.listed))) return;
      if (!may()) return;
      const by = { machineId: id, keyVersion: s.keyVersion, epoch: s.epoch, km: s.key, under };
      await this.turn(() => this.met(by));
      this.rests.delete(id);
    } catch (e) {
      const pause = isLimited(e) ? TURN_MS : (this.rests.get(id)?.pause ?? ASK_AGAIN_MS);
      const next = isLimited(e) ? ASK_AGAIN_MS : Math.min(2 * pause, ASK_AGAIN_MAX_MS);
      this.rests.set(id, { until: this.now() + pause, pause: next });
    }
  }

  private async met(m: Met): Promise<void> {
    if (!this.open) await this.read();
    if (this.isLate(m)) {
      this.again = true;
      return;
    }
    const gives = this.gives(m.machineId);
    if (this.none() && gives) await this.begin(m);
    if (!this.open && !(this.opensBy(m.machineId) && (await this.unlockBy(m)))) {
      this.tried.add(m.machineId);
      if (gives && this.lost()) await this.begin(m);
    }
    if (!this.open || !gives) return;
    if (!this.sure() && !(await this.vouchedBy(m))) return this.begin(m);
    const ref = this.refs().find((r) => r.machineId === m.machineId);
    const newer = ref !== undefined && m.keyVersion === ref.keyVersion && m.epoch > ref.epoch;
    // A secret changes with Lock when someone is shut out.
    if (this.spent() || (newer && this.d.lockOpen())) await this.begin(m);
    else if (ref === undefined || newer || m.keyVersion > ref.keyVersion)
      await this.write(
        () => {},
        (held, wraps) => addWrap(held, wraps, m),
      );
  }

  private async vouchedBy(m: Met): Promise<boolean> {
    const { held, stored } = this;
    if (held === null || stored === null || stored === undefined) return false;
    if (!(await wrapOpens(held, stored.wraps, m))) return false;
    await this.keep({ ...held, vouched: this.vouch(m, stored.wraps) });
    return true;
  }

  private async unlockBy(m: Met): Promise<boolean> {
    const s = this.stored;
    if (s === null || s === undefined) return false;
    const vouched = this.vouch(m, s.wraps);
    const held = await unlock(this.d.account, m, s.wraps, this.held);
    await this.openStored(held && { ...held, vouched });
    return this.open;
  }

  // The account's first key, or its next, with everything this browser knows sealed under it. One that had
  // the key and has not read the documents knows only what the control plane says is in them.
  private async begin(m: Met): Promise<void> {
    if (this.held !== null && this.layout === null) return;
    const s = this.stored ?? null;
    const state = this.layout?.state ?? (await this.d.api.workspace()).state;
    const names = new Map(this.names);
    for (const l of this.listed)
      if (!names.has(l.machine_id))
        names.set(l.machine_id, this.entry(l.machine_id, this.typed.get(l.machine_id) ?? l.alias));
    const seen = this.held?.seen;
    const made = await newAccountKey(this.d.account, [m], [...names.values()], state, {
      generation: ((s === null ? null : storedGeneration(s.wraps)) ?? 0) + 1,
      version: Math.max(seen?.names?.version ?? 0, seen?.workspace?.version ?? 0) + 1,
    });
    if (made.workspace === null) return;
    const r = await this.d.api.putSealed({
      user_id: this.d.account.id,
      names: { revision: s?.names.revision ?? 0, sealed: encodeBase64Url(made.names) },
      workspace: { revision: s?.workspace?.revision ?? 0, sealed: encodeBase64Url(made.workspace) },
      wraps: encodeBase64Url(made.wraps),
    });
    if (r.kind === 'conflict') await this.take(r.now);
    else {
      this.removed = false;
      this.wasSealed = true;
      this.stored = {
        wraps: made.wraps,
        names: { revision: r.names, blob: made.names },
        workspace: { revision: r.workspace, blob: made.workspace },
      };
      this.open = false;
    }
    if (!this.open) await this.unlockBy(m);
  }
}

const NONE = new Uint8Array(0);

// As the control plane answers for a readable one.
const ALIAS_TAKEN = {
  type: 'about:blank',
  title: 'Name taken',
  status: 409,
  code: 'alias_taken',
} as const;
