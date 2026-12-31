// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Which machines are in the owner's network, as a passkey signed it: the newest such list this browser has seen,
// who has yet to take it, and whom the next one may name.

import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { RosterPlace } from '@/api/types';
import { headOf, type OwnChain } from './chain';
import { LockError, same } from './codec';
import type { KeeperDeps } from './keeper';
import type { Machines, Seen, Where } from './machines';
import { decodeSigned } from './passkey';
import type { Phase } from './phase';
import { KEEPS_LIST, MAY_KEEP_LIST } from './questions';
import {
  decodeRoster,
  follows,
  LAST_SEQ,
  rosterHead,
  rosterMachine,
  verifyRoster,
  type Roster,
  type RosterMachine,
} from './roster';
import type { KeptRoster, KnownMachine } from './store';

export interface NetworkView {
  // Which list this is, as it goes back with what is signed over it. None: there is none in this epoch.
  head: string | undefined;
  // Under the key this browser holds each to, where it knows one.
  members: readonly string[];
  // In the list under another key than that, so nobody lets them in.
  rekeyed: readonly string[];
  // Of those, the ones whose new key a person has vouched for here.
  verified: readonly string[];
  // In the last list of an epoch that is over, which no machine goes by any more.
  were: readonly string[];
  // Named by an earlier list of this lock, and not by the newest, whatever epoch that is of.
  dropped: readonly string[];
  // Whom the next list may name.
  may: readonly string[];
  // Those not known to go by the newest list: whom it left out may still get in there.
  waiting: readonly string[];
  // Of those, the ones that took another list with its number.
  split: readonly string[];
  // The passkey that signed the last list there can be in this epoch.
  lastBy: Uint8Array | null;
}

export interface Page {
  chain(): OwnChain | null;
  phase(): Phase;
}

interface Held {
  roster: Roster;
  head: Uint8Array;
  signed: Uint8Array;
}

const b64 = encodeBase64Url;

const APART: readonly Where[] = ['never', 'unlocked', 'other'];

export class Network {
  private kept: KeptRoster | null = null;
  private held: Held | null = null;
  private were: readonly RosterMachine[] = [];
  private dropped: readonly string[] = [];
  // The state of the lock that these were read under.
  private at: Uint8Array | null = null;
  private readonly keyIds = new Map<string, RosterMachine>();

  constructor(
    private readonly d: Pick<KeeperDeps, 'accountId' | 'store'>,
    private readonly machines: Machines,
    private readonly page: Page,
  ) {}

  load(kept: KeptRoster | null): void {
    this.kept = kept;
    this.at = null;
  }

  // Before anything here is read: the history may have gone on, and a pin may have come.
  async follow(): Promise<void> {
    for (const id of this.machines.which(MAY_KEEP_LIST, () => true)) await this.itsKey(id);
    const chain = this.page.chain();
    const at = chain && headOf(chain);
    if (at !== null && this.at !== null && same(at, this.at)) return;
    this.held = null;
    this.were = [];
    this.dropped = [];
    if (chain !== null && this.kept !== null) await this.read(chain, this.kept);
    this.at = at;
  }

  private async read(chain: OwnChain, kept: KeptRoster): Promise<void> {
    try {
      const roster = decodeRoster(decodeSigned(kept.signed).statement);
      if (!same(kept.lockId, chain.state.lockId)) return;
      this.were = roster.machines;
      this.dropped = kept.dropped;
      this.held = await this.judge(chain, kept.signed);
      this.were = [];
    } catch (e) {
      if (!(e instanceof LockError)) throw e;
    }
  }

  private async judge(chain: OwnChain, signed: Uint8Array): Promise<Held> {
    const roster = await verifyRoster(chain.state, signed);
    return { roster, head: await rosterHead(roster), signed };
  }

  private async itsKey(id: string): Promise<void> {
    const { pin } = this.machines.at(id);
    if (pin === null) return;
    const known = `${id} ${pin.keyVersion} ${b64(pin.machineKey)}`;
    if (!this.keyIds.has(known)) this.keyIds.set(known, await rosterMachine(pin));
  }

  pinned(id: string): RosterMachine | null {
    const { pin } = this.machines.at(id);
    return pin === null ? null : this.keyOf(pin);
  }

  private keyOf(pin: KnownMachine): RosterMachine | null {
    return this.keyIds.get(`${pin.machineId} ${pin.keyVersion} ${b64(pin.machineKey)}`) ?? null;
  }

  // Asked for with no lock here too: what a machine then shows is judged once a touch has said whose the lock is.
  get place(): RosterPlace {
    const { held } = this;
    return held === null ? { seq: 0 } : { seq: held.roster.seq, head: b64(held.head) };
  }

  get next(): number {
    return (this.held?.roster.seq ?? 0) + 1;
  }

  // From any machine: whose passkey signed it and in which epoch decides.
  async hear({ report }: Seen): Promise<void> {
    await this.follow();
    const chain = this.page.chain();
    if (chain === null || report.roster === undefined) return;
    try {
      const next = await this.judge(chain, decodeBase64Url(report.roster));
      if (this.held === null || follows(next.roster, this.held.roster)) await this.keep(chain, next);
    } catch (e) {
      if (!(e instanceof LockError)) throw e;
    }
  }

  // False where another list or a Change came first, and this one is in force nowhere.
  async add(chain: OwnChain, signed: Uint8Array): Promise<boolean> {
    const next = await this.judge(chain, signed);
    await this.keep(chain, next);
    return this.held !== null && same(this.held.head, next.head);
  }

  private async keep(chain: OwnChain, next: Held): Promise<void> {
    const { lockId, epoch, seq } = next.roster;
    const { changes } = chain;
    const on = { lockId: chain.state.lockId, changes };
    const kept = await this.d.store.keepRoster(
      this.d.accountId,
      { lockId, epoch, seq, signed: next.signed, dropped: [] },
      on,
    );
    if (kept === null) return;
    this.load(kept);
    await this.follow();
  }

  private isUnderIt(id: string): boolean {
    return this.page.phase() === 'held' && this.machines.where(id) === 'locked';
  }

  private isAtIt(pin: KnownMachine | null): boolean {
    const head = pin?.roster?.head;
    return this.held !== null && head != null && same(head, this.held.head);
  }

  // One that refused it, or said nothing of a list when it was last asked, is not given it again until it says
  // something else.
  lacks(id: string): boolean {
    const { pin, heard } = this.machines.at(id);
    if (this.held === null || pin?.roster === undefined || !this.isUnderIt(id)) return false;
    if (pin.roster.seq >= this.held.roster.seq) return false;
    if (heard === null || !this.machines.believed(id)) return true;
    return heard.report.roster_seq !== undefined && heard.report.roster_refused === undefined;
  }

  // One that waits, and did not say which list it goes by. It may say so the next time.
  isSilent(id: string): boolean {
    return this.waits(id) && this.machines.at(id).heard?.report.roster_seq === undefined;
  }

  // By the head that the machine signed for last.
  hasNewest(id: string): boolean {
    return this.isUnderIt(id) && this.isAtIt(this.machines.at(id).pin);
  }

  get signed(): Uint8Array | null {
    return this.held?.signed ?? null;
  }

  // The entry for each of these. One in the list keeps the key it was signed with, whatever has been compared
  // since: which key is the newer is the control plane's word. Another key gets in once the list has left the
  // machine out, and it is one that a person vouched for here, or that the last epoch had.
  entries(ids: readonly string[]): RosterMachine[] | null {
    const all = ids.map((id) => this.entry(id));
    return all.every((m) => m !== null) ? all : null;
  }

  private entry(id: string): RosterMachine | null {
    const isIt = (m: RosterMachine) => m.id === id;
    const listed = this.held?.roster.machines.find(isIt);
    if (listed !== undefined) return listed;
    const { pin } = this.machines.at(id);
    const own = this.pinned(id);
    if (pin?.vouched === true) return own;
    const was = this.were.find(isIt);
    return was !== undefined && (pin === null || isSame(was, own)) ? was : null;
  }

  // The key vouched for here can be the one from before, where another browser signed the new one into the list. So
  // the machine has to answer with it, or while it has not on this visit, it has to be the later one.
  private isNewVouched({ id, keyVersion }: RosterMachine): boolean {
    const { pin, heard } = this.machines.at(id);
    if (pin?.vouched !== true) return false;
    return heard === null ? pin.keyVersion > keyVersion : this.machines.believed(id);
  }

  get view(): NetworkView | null {
    const { held } = this;
    if (
      this.page.phase() !== 'held' ||
      (held === null && !this.machines.some(KEEPS_LIST, ({ pin }) => pin?.roster !== undefined))
    )
      return null;
    const listed = held?.roster.machines ?? [];
    const fits = ({ id, ...m }: RosterMachine) => {
      const { pin } = this.machines.at(id);
      return pin === null || isSame({ id, ...m }, this.keyOf(pin));
    };
    const ids = (ms: readonly RosterMachine[]) => ms.map((m) => m.id);
    const rekeyed = listed.filter((m) => !fits(m));
    const known = this.machines.which(MAY_KEEP_LIST, () => true);
    const mayGoByOne = [...new Set([...known, ...ids(listed), ...this.dropped])];
    const waiting = mayGoByOne.filter((id) => this.waits(id));
    return {
      head: this.place.head,
      members: ids(listed.filter(fits)),
      rekeyed: ids(rekeyed),
      verified: ids(rekeyed.filter((m) => this.isNewVouched(m))),
      were: ids(this.were.filter(fits)),
      dropped: this.dropped,
      may: [...new Set([...known, ...ids(listed), ...ids(this.were)])].filter(
        (id) => this.entry(id) !== null,
      ),
      waiting,
      split: waiting.filter((id) => {
        const place = this.machines.at(id).pin?.roster;
        return this.isUnderIt(id) && place?.head != null && place.seq === held?.roster.seq;
      }),
      lastBy: held?.roster.seq === LAST_SEQ ? decodeSigned(held.signed).credentialId : null,
    };
  }

  // One that has nothing to do with this lock lets nobody in by its list. One that says nothing of a list may
  // have one: the control plane can have left that out of the question. Nobody reaches one that is gone from the
  // account. That is the control plane's word, so a signed list has to have left it out too. It can still hide one
  // that was switched off and has yet to hear of it, which is named again once it is back in the account.
  private waits(id: string): boolean {
    return (
      this.held !== null &&
      !(this.dropped.includes(id) && this.machines.isUnlisted(id)) &&
      !APART.includes(this.machines.placed(id)) &&
      !this.isAtIt(this.machines.at(id).pin)
    );
  }
}

const isSame = (a: RosterMachine, b: RosterMachine | null): boolean =>
  b !== null && a.keyVersion === b.keyVersion && a.alg === b.alg && same(a.keyId, b.keyId);
