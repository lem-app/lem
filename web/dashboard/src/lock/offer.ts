// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { OwnChain } from './chain';
import { same } from './codec';
import { MOST, type KeeperDeps, type Offer } from './keeper';
import type { Phase } from './phase';
import type { Passkey } from './statements';
import { hasAnswered, keepAnswer } from './store';
import type { Touch } from './touch';

export interface Place {
  // The person trusts this browser.
  trusted: boolean;
  // This browser has a pass that is still good.
  open: boolean;
  // A machine has just said that there is no newer history.
  checked: boolean;
  pending: boolean;
  passkeys: readonly Pick<Passkey, 'syncable'>[];
  // What opened this lock on this page, and where the browser says it is.
  by: { attachment: string | null; syncable: boolean } | null;
  // Whether this device could have a passkey of its own.
  makesHere: boolean;
  answered: (o: Offer) => boolean;
}

/** Whether a passkey may be offered in this browser, and which: every condition is here. A security key is
 * another device too, and its passkeys cannot sync. */
export function mayOffer({
  trusted,
  open,
  checked,
  pending,
  passkeys,
  by,
  makesHere,
  answered,
}: Place): Offer | null {
  if (!trusted || !open || pending) return null;
  const elsewhere = by?.attachment === 'cross-platform' && by.syncable;
  if (elsewhere && makesHere && passkeys.length < MOST && !answered('here')) return 'here';
  const alone = checked && passkeys.length === 1 && passkeys[0]?.syncable === false;
  return alone && !answered('second') ? 'second' : null;
}

// What it goes by of the page.
export interface Page {
  isOver(): boolean;
  // The person trusts this browser.
  isTrusted(): boolean;
  // This browser has a pass that is still good.
  isLive(): boolean;
  // A machine has answered since the page opened.
  isChecked(): boolean;
  chain(): OwnChain | null;
  pending(): Uint8Array | null;
  phase(): Phase;
  draw(): void;
}

export class Offers {
  // What opened the lock on this page last.
  private opened: (NonNullable<Place['by']> & { lockId: Uint8Array; makesHere: boolean }) | null = null;
  // The offers that were answered on this page, for a storage that keeps nothing.
  private readonly refused = new Set<string>();

  constructor(
    private readonly d: Pick<KeeperDeps, 'accountId' | 'makesHere'>,
    private readonly page: Page,
  ) {}

  get passkeyOffer(): Offer | null {
    const { opened } = this;
    const chain = this.page.chain();
    if (chain === null) return null;
    const { lockId, passkeys } = chain.state;
    const by = opened !== null && same(opened.lockId, lockId) ? opened : null;
    const { accountId } = this.d;
    return mayOffer({
      trusted: this.page.isTrusted(),
      open: this.page.phase() === 'held' && this.page.isLive(),
      checked: this.page.isChecked(),
      pending: this.page.pending() !== null,
      passkeys,
      by,
      makesHere: by?.makesHere === true,
      answered: (o) =>
        this.refused.has(`${o} ${encodeBase64Url(lockId)}`) || hasAnswered(accountId, o, lockId),
    });
  }

  answered(o: Offer): void {
    const chain = this.page.chain();
    if (chain === null) return;
    const { lockId } = chain.state;
    this.refused.add(`${o} ${encodeBase64Url(lockId)}`);
    keepAnswer(this.d.accountId, o, lockId);
    this.page.draw();
  }

  async openedBy(by: Awaited<ReturnType<Touch>> | undefined): Promise<void> {
    this.opened = null;
    const state = this.page.chain()?.state;
    if (state === undefined || by === undefined) return;
    const id = new Uint8Array(by.rawId);
    const makes = (await this.d.makesHere?.()) === true;
    if (this.page.isOver()) return;
    this.opened = {
      lockId: state.lockId,
      attachment: by.authenticatorAttachment ?? null,
      syncable: state.passkeys.some((p) => p.syncable && same(p.credentialId, id)),
      makesHere: makes,
    };
    this.page.draw();
  }
}
