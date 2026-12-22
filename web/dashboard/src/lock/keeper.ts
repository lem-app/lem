// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The one place where the page decides about Lock: which machine key it believes, and what it shows a
// machine. Everything else asks here. The control plane relays all of it and is believed in none of
// it: a code is a hint of what to ask next, and only what a passkey, this browser or a machine it
// knows has signed changes anything.

import type { HostKey, LockCode, MachineSummary } from '@/api/types';
import type { AskDeps } from './ask';
import type { Created } from './passkey';
import type { KnownMachine, LockStore } from './store';
import type { Passkey } from './statements';
import type { ConnectionAsk, ConnectionLock } from './tab';
import type { Touch } from './touch';

// Why the page goes no further with a machine. Each has fixed words, and what a person can do.
export type Stop =
  // This browser needs a touch: the unlock card.
  | 'unlock'
  // No reason to believe the machine's key: neither a pin nor an endorsement.
  | 'key'
  // The machine has not taken the latest Changes, and did not take them now.
  | 'behind'
  // The machine and this browser each hold a Change that the other cannot take.
  | 'fork'
  // The machine has another lock than this browser. Where that is a newer one of the owner's, unlock()
  // with this machine's ID goes over to it.
  | 'other'
  // This browser knows a lock of another account, and none of the one that is signed in: the control
  // plane may have named another account to get past it. accept() is the person's word that it is meant.
  | 'account'
  | 'clock'
  | 'unreadable'
  | 'unwritable'
  // No answer the machine signed.
  | 'silent'
  | 'refused';

export const STOP_TEXT: Record<Stop, string> = {
  unlock: 'Unlock this browser first.',
  key: 'This browser cannot tell whether this is your machine. Open it from a browser that has opened it before, then try again.',
  behind: 'This machine has not taken your latest passkeys yet.',
  fork: 'This machine took other changes to your passkeys. Run lem unlock in a terminal on it.',
  other: 'This machine is locked with other passkeys.',
  account: 'This browser is locked for another account.',
  clock: "This machine's clock and this browser's disagree. Set the right time on both, then try again.",
  unreadable: 'This machine cannot read its lock. Run lem unlock in a terminal on it.',
  unwritable: "This machine's disk is full or failing. It lets you in again once that is put right.",
  silent: 'No answer from the machine.',
  refused: 'The machine refused.',
};

export class LockStop extends Error {
  constructor(readonly what: Stop) {
    super(STOP_TEXT[what]);
    this.name = 'LockStop';
  }
}

// Where a machine stands beside this browser's lock, by the last report it signed. Nothing here is
// ever the control plane's word.
export type Standing =
  | 'locked'
  | 'unlocked'
  | 'behind'
  | 'joining'
  | 'fork'
  | 'other'
  | 'unreadable'
  | 'unwritable'
  // Its key is not one this browser has reason to believe, so neither is its report.
  | 'key'
  // It has not answered yet.
  | 'unknown';

export interface MachineView {
  stands: Standing;
  // It has signed a report since this page opened.
  reached: boolean;
  // By its last report it still takes a passkey that has been removed.
  acceptsRemoved: boolean;
  // Shares it lists and lets nobody in on until the owner proves them again.
  sharesEnded: readonly string[];
}

export interface PasskeyView extends Passkey {
  // adding, removing: signed here, and no machine has shown that it took it. removed: gone from the
  // lock, and still listed for as long as a machine in acceptedBy would let it in.
  state: 'in' | 'adding' | 'removing' | 'removed';
  acceptedBy: readonly string[];
}

export type Change = { add: Passkey } | { remove: Uint8Array } | { signOut: true } | { off: true };

// signed: it is this browser's to hand over, and pending until a machine shows it took it. Nothing
// was signed otherwise. The last three come before any touch.
export type Changed = 'signed' | 'declined' | 'pending' | 'no-machine' | 'no-passkey-stays';

export interface LockView {
  // off: no lock is known here. locked: there is one, and this browser has no pass that is good now.
  // open: it has.
  state: 'off' | 'locked' | 'open';
  // The pass's end, in Unix seconds, while open.
  until: number | null;
  // A machine has signed a report since this page opened. Before that all below is as it was last.
  checked: boolean;
  // Empty until this browser holds the chain itself.
  passkeys: readonly PasskeyView[];
  // A Change of this browser's that no machine has shown it took.
  pending: 'add' | 'remove' | 'signOut' | 'off' | null;
  // Every machine this browser knows, by ID, whether or not the control plane lists it.
  machines: ReadonlyMap<string, MachineView>;
}

// navigator.credentials.create({ publicKey }).
export type Create = (options: PublicKeyCredentialCreationOptions) => Promise<Created>;

export interface Passkeys {
  touch: Touch;
  create: Create;
}

export interface OperationAsk {
  // Over the sealed request.
  requestHash: Uint8Array;
  // The document's own key and not_after.
  key: string;
  notAfter: number;
}

export interface KeeperDeps extends AskDeps {
  accountId: string;
  // Host name of the dashboard: the passkeys' home for good.
  rpId: string;
  // me.lock. Without it a browser that knows no lock says nothing of Lock.
  offered: boolean;
  store: LockStore;
  // In milliseconds, this browser's own clock. Never a time that the control plane gave.
  now?: () => number;
}

// What the page asks of Lock. Screens and tests take this, not the class.
export interface Lock {
  readonly view: LockView;
  subscribe(fn: () => void): () => void;

  // Which key to hold this machine to, or null where no lock is known and the page goes by the control
  // plane as it always has. named: the key the control plane just gave, if it gave one. guest: it was
  // offered as somebody else's machine, which one of the owner's never is. Throws a LockStop.
  machine(machineId: string, named: HostKey | null, guest?: boolean): Promise<KnownMachine | null>;

  // What to send as lock: undefined for nothing.
  connection(machineId: string, ask: ConnectionAsk): Promise<string | undefined>;
  operation(machineId: string, ask: OperationAsk): Promise<string | undefined>;
  // epk: the one-time key the secret is to be sealed to.
  secret(machineId: string, epk: Uint8Array): Promise<string | undefined>;

  // A machine refused with this code. Resolves when asking once more is worth it, which a caller does
  // once; throws the LockStop to show otherwise. The code itself is believed in nothing.
  heed(machineId: string, code: LockCode): Promise<void>;
  // A machine let this browser in: endorses its key for the owner's other browsers when that is due.
  tend(machineId: string): Promise<void>;

  // From here on, only after a person's press. A touch that the person declines rejects as WebAuthn
  // does: see declined().

  // One touch: this browser's next pass, or its first. machineId: go over to the lock of the machine
  // that said 'other'. The passkey itself must name that lock, and one that was left is never gone
  // back to.
  unlock(k: Pick<Passkeys, 'touch'>, machineId?: string): Promise<void>;
  // Two touches: a new passkey, and its first use. Nothing is locked before the second. name: what the
  // password manager shows beside the passkey. created: the passkey is there, and the second touch
  // waits for a press of its own, which calls again.
  turnOn(
    k: Passkeys,
    name: string,
    machines: readonly MachineSummary[],
    created: (again: () => void) => void,
  ): Promise<void>;
  // One Change, one touch, handed to every machine that is there. It is made on the newest state, which
  // a machine is asked for first.
  change(c: Change, k: Pick<Passkeys, 'touch'>, machines: readonly MachineSummary[]): Promise<Changed>;
  // Resolves once this machine has signed that it stands where this browser does, with whatever it was
  // handed: what waits for a Change to arrive, such as proving a share again, goes on from there.
  taken(machineId: string): Promise<void>;
  // Locks a machine that is not, such as one that was off when Lock came on. No touch.
  lockMachine(machineId: string): Promise<void>;
  // For another passkey of this lock: what to create it with. It is in the set once change() has added
  // it. Not async, for a press must lead to the browser's dialog at once: await find() when the dialog
  // that offers it opens, or a passkey added elsewhere may be overwritten.
  newPasskey(name: string): PublicKeyCredentialCreationOptions;
  // Lets a tab's key, uncompressed P-256, open one resource: the handover for that tab, or null where
  // no lock is known. Only for an opening the person started or confirmed. Throws a LockStop.
  delegate(at: { machineId: string; resource: string }, tabKey: Uint8Array): Promise<Uint8Array | null>;

  // Asks the machines that are there whether there is a lock, one after another, until one says so:
  // before Lock is offered, and before a machine is added. Then what a new machine is told of it, or
  // null for no lock. Throws the 'unlock' stop where there is one and this browser has not made sure
  // that it is the owner's.
  find(machines: readonly MachineSummary[]): Promise<{ id: Uint8Array; head: Uint8Array } | null>;
  // A machine this browser has just added, with the key the ceremony showed. Refuses, with the 'key'
  // stop, an ID it knows already by another key.
  added(machineId: string, key: Uint8Array, keyVersion: number): Promise<void>;
  // After the 'key' stop: the code that lem prints on that machine, as the person typed it. False: it
  // is another machine's. The page must never show what it expects.
  trust(machineId: string, code: string): Promise<boolean>;
  // After the 'account' stop.
  accept(): Promise<void>;

  // Signed out, or the page is another user's: nothing is shown, signed or stored any more.
  close(): void;
}

export const OFF: LockView = {
  state: 'off',
  until: null,
  checked: false,
  passkeys: [],
  pending: null,
  machines: new Map(),
};

const notBuilt = (): never => {
  throw new Error('not built');
};

export class LockKeeper implements Lock {
  readonly view = OFF;

  constructor(readonly d: KeeperDeps) {}

  subscribe = () => () => {};
  machine = () => Promise.resolve(null);
  connection = () => Promise.resolve(undefined);
  operation = () => Promise.resolve(undefined);
  secret = () => Promise.resolve(undefined);
  heed = async () => notBuilt();
  tend = () => Promise.resolve();
  unlock = async () => notBuilt();
  turnOn = async () => notBuilt();
  change = async () => notBuilt();
  newPasskey = () => notBuilt();
  delegate = () => Promise.resolve(null);
  find = () => Promise.resolve(null);
  taken = async () => notBuilt();
  lockMachine = async () => notBuilt();
  trust = async () => notBuilt();
  accept = async () => notBuilt();
  added = () => Promise.resolve();
  close(): void {}
}

// What a pane's connection to one of the owner's machines gets.
export const forMachine = (lock: Lock, machineId: string): ConnectionLock => ({
  check: async (named) => void (await lock.machine(machineId, named)),
  answer: (ask) => lock.connection(machineId, ask),
  refused: (code) => lock.heed(machineId, code),
});

// The browser's own dialogs.
export const PASSKEYS: Passkeys = {
  touch: async (publicKey) => {
    const c = await navigator.credentials.get({ publicKey });
    if (c === null) throw new DOMException('no passkey answered', 'NotAllowedError');
    return c as unknown as Awaited<ReturnType<Touch>>;
  },
  create: async (publicKey) => {
    const c = await navigator.credentials.create({ publicKey });
    if (c === null) throw new DOMException('no passkey was made', 'NotAllowedError');
    return c as unknown as Created;
  },
};

// The person closed the dialog, or it ran out of time: WebAuthn does not say which.
export const declined = (e: unknown): boolean =>
  e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError');

// Where the page may offer to turn Lock on. Until pop-outs, sharing and every Change work under it,
// staging alone.
export const mayTurnOn = (d: { offered: boolean; staging: boolean }): boolean => d.offered && d.staging;
