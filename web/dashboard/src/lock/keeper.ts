// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The one place where the page decides about Lock: which machine key it believes, and what it shows a
// machine. Everything else asks here. The control plane relays all of it and is believed in none of
// it: a code is a hint of what to ask next, and only what a passkey, this browser or a machine it
// knows has signed changes anything.

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { OperationOutcome } from '@/api/operations';
import type { HostKey, LockCode, MachineSummary, OperationDoc } from '@/api/types';
import type { AskDeps } from './ask';
import type { Created } from './passkey';
import type { KnownMachine, LockStore } from './store';
import type { Passkey } from './statements';
import type { ConnectionAsk, ConnectionLock } from './tab';
import type { Touch } from './touch';

import { LockStop, type Stop } from './stop';

export { LockStop, STOP_TEXT, type Stop } from './stop';

// Where a machine stands beside this browser's lock, by the last report it signed under a key this
// browser believes. Nothing here is ever the control plane's word.
export type Standing =
  // With the very state this browser holds. Only this may be called locked.
  | 'locked'
  | 'behind'
  | 'joining'
  | 'fork'
  | 'other'
  // It never had this lock, as far as this browser has seen: lockMachine() locks it.
  | 'never'
  // The lock is over, this browser never knew this machine, and it says that it has none. Nobody vouches
  // for its key, so that is no proof that it is off, and it is never reached. It is one like any other, as
  // a machine is without Lock: open it and share from it, and where a screen says what is off, name it as
  // not checked. Should it refuse because it has a lock after all, it stands otherwise from then on, and
  // heed() stops with one of two:
  // 'other': another lock than the one that is over here. Offer the unlock card with its ID, for
  // unlock(k, machineId) goes over to that lock by its passkey. It is not reached before that.
  // 'key': the very lock that is over here, whose end it has not taken. Offer to compare its code: after
  // trust() it is given that end, without a touch.
  | 'unmet'
  // It had it and has it no more: turned off, or lem unlock.
  | 'unlocked'
  | 'unreadable'
  | 'unwritable'
  // Its key is not one this browser has reason to believe, so neither is its report: trust().
  | 'key'
  // It has not answered yet.
  | 'unknown';

// The words for a row, everywhere.
export const STANDING_TEXT: Record<Standing, string> = {
  locked: 'Locked',
  behind: 'Waiting for your latest passkeys',
  joining: 'Waiting for your passkeys',
  fork: 'Has other passkey changes',
  other: 'Locked with other passkeys',
  never: 'Not locked',
  unmet: 'Not checked',
  unlocked: 'Not locked',
  unreadable: 'Cannot read its lock',
  unwritable: 'Cannot write to its disk',
  key: 'Not verified',
  unknown: 'Not checked',
};

// A share as the machine holds and signs it. Only IDs: whose name and which label go with them is the
// control plane's word.
export interface MachineShare {
  id: string;
  resource: string;
  grantee: string;
  role: string;
  // Unix milliseconds, on the machine's clock. For one that is not ended, the end the machine holds it to,
  // which an owner's browser signed and a repin has to name exactly. For one that is ended it comes from
  // the machine's own list and may be the control plane's choice: decide nothing by it.
  notAfter: number;
  held: boolean;
  // It lets nobody in until the owner proves it again.
  ended: boolean;
}

export interface MachineView {
  // As it last said, perhaps in an earlier session: a screen that says it is so now wants reached too.
  stands: Standing;
  // It answered when it was last asked, since this page opened; nobody has called it away since; and its
  // key is one this browser has reason to believe. Any other key is stands 'key' and never reached, for the
  // machine itself was not checked. Before any lock is known here there is no such reason to go by, and any
  // signed answer counts. While it is asked again, what it answered before on this visit stays until the
  // new answer is here or fails.
  reached: boolean;
  // It was asked on this visit, was there, and said nothing the last time. Only this is "did not answer":
  // neither reached nor silent is a machine nobody has asked yet, and a row shows what it last said.
  silent: boolean;
  // When the last report came, in Unix seconds; null for none.
  at: number | null;
  // By its last report it still takes a passkey that has been removed.
  acceptsRemoved: boolean;
  // What it told on this visit, under a key this browser believes. Null is never "none": it has not told,
  // its engine does not, or it could not read them. sharesCut: there are more than it told, and those in
  // force came first.
  shares: readonly MachineShare[] | null;
  sharesCut: boolean;
}

export interface PasskeyView extends Passkey {
  // adding, removing: signed here, and no machine has shown that it took it. removed: gone from the
  // lock, and still listed for as long as a machine in acceptedBy would let it in.
  state: 'in' | 'adding' | 'removing' | 'removed';
  acceptedBy: readonly string[];
}

export type Change = { add: Passkey } | { remove: Uint8Array } | { signOut: true } | { off: true };

// How a press ended. All but 'done' and 'lost' left everything as it was, with nothing signed sent.
export type Outcome =
  // Signed. What has become of it on each machine is in the view, and nowhere else.
  | 'done'
  // The dialog was closed, or ran out of time, or the signal ended it.
  | 'declined'
  // A passkey of another lock answered, or one that is no longer in this lock.
  | 'other-passkey'
  | 'removed'
  // This browser can make or use no passkey.
  | 'unsupported'
  // Another Change was made in this one's place meanwhile: look at what there is now and press again.
  | 'lost'
  // The rest come before any touch. An earlier Change is still on its way.
  | 'pending'
  // No machine answered with a report this browser can believe.
  | 'no-machine'
  // There is a lock already: unlock() instead.
  | 'locked'
  // This browser has no pass that is good now.
  | 'needs-unlock'
  // The only passkey that could sign is the one to be removed.
  | 'no-passkey-stays';

// What turnOn() came to, each machine it was given by what that machine has signed.
export interface TurnedOn {
  locked: readonly string[];
  // Did not start, did not say so, or is not there. Whoever is connected to one of these still is.
  notLocked: readonly string[];
}

// What this browser's own store has to say of a lock of this account. Under loading and unreadable a
// screen states nothing as a fact, and nothing goes on by the control plane's word.
export type Kept =
  // There is something, and it has not been read yet.
  | 'loading'
  // It cannot be read, or what was kept of a lock in force is gone.
  | 'unreadable'
  // No lock of this account was ever known here.
  | 'none'
  // One is in force, or a machine has shown one that the person has not made sure of yet. With state 'off'
  // it is another than the one kept here, which is over: those that stand 'other' have it, or 'key' where
  // the last answer was under another key. No machine is added until the person has said which it is:
  // unlock(k, machineId) with a passkey of the new lock, or forget(machineId), which works for one that is
  // never there again. A screen offers both, or the person is stuck.
  | 'known'
  // It was turned off, by a passkey of its own. A machine this browser never knew then is one like any other,
  // and stands 'unmet'; one that has not signed for the end stands 'behind'.
  | 'over';

export interface LockView {
  kept: Kept;
  // off: no lock is known here. locked: there is one whose history is in hand and checked, so a press
  // goes straight to the browser's dialog, and this browser has no pass that is good now. open: it has.
  state: 'off' | 'locked' | 'open';
  // The pass's end by this browser's own store, in Unix seconds, while open.
  until: number | null;
  // A machine has signed a report since this page opened. Before that all below is as it was last.
  checked: boolean;
  // Machines are being asked now, so one that has not answered may still do so.
  asking: boolean;
  // Empty until this browser holds the chain itself.
  passkeys: readonly PasskeyView[];
  // A Change of this browser's that no machine has shown it took.
  pending: 'add' | 'remove' | 'signOut' | 'off' | null;
  // What this browser's last Change was, where another took its place: nothing of it happened. Until the
  // next change().
  lost: 'add' | 'remove' | 'signOut' | 'off' | null;
  // This browser knows the lock of another account, and the person has not said that this one is meant.
  account: boolean;
  // This browser has held a lock of this account, one that is over too. Right from the first render.
  known: boolean;
  // The lock kept here may be one nobody can use any more: a machine it was on has signed that it has it
  // no more, and none that is reached has it, or any other. turnOn() then makes another in its place. The
  // machines not reached may still be on: name them, as not checked where stands is 'key'.
  mayRetire: boolean;
  // A machine on the page's list lacks something this browser holds, or was not heard since Lock came on,
  // and is asked once it is there. No event tells that it is: LockDelivery reads the list again meanwhile.
  awaits: boolean;
  // The control plane offers Lock here, by its own word. Without it a browser that knows no lock shows
  // nothing of Lock and asks nobody. One that knows a lock goes on as before: were that word enough to
  // hide it, the control plane could take Lock away by leaving it out.
  offered: boolean;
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
  // Runs one operation, proven like any other.
  run: (machineId: string, doc: OperationDoc) => Promise<OperationOutcome>;
  // A passkey this browser removed is gone from the lock, by a machine's word: the password manager may
  // hide it.
  gone?: (credentialId: Uint8Array) => void;
  // The machine has another secret than when it was last heard, so what this page kept of the old one opens
  // nothing there, and the machine cannot say so: it would only stay silent. Seen by the lock key in its
  // report, a public key made from the secret, which is 32 random bytes: whoever reads it can test no
  // guess, and learns only that the secret changed, as the epoch beside every sealed secret says already.
  renewed?: (machineId: string) => void;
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

  // From here on, only after a person's press. Only unlock, turnOn and change raise a passkey dialog.

  // One touch: this browser's next pass, or its first. No dialog, and 'no-machine', unless a machine has
  // answered on this visit; where none was asked yet, it asks first. One it believes, except in a browser
  // that holds no lock, where any signed report is enough: it knows no machine's key yet, and the passkey
  // itself names the lock. machineId: go over to the lock of the machine that said 'other'. The passkey
  // must name that lock, and one that was left is never gone back to.
  unlock(k: Pick<Passkeys, 'touch'>, machineId?: string): Promise<Outcome>;
  // Two touches: a new passkey, and its first use. Nothing is locked before the second. name: what the
  // password manager shows beside the passkey. created: the passkey is there, and the second touch
  // waits for a press of its own, which calls again. A lock that was made is no machine locked: each is
  // named in the answer. With many machines this takes minutes, for it leaves room for what else the
  // person does; each shows in the view as soon as it is locked. The keys of machines this browser never
  // met are taken once, at the second touch, of those that had answered: one that comes later, while the
  // dialog is still open too, stands 'key', and its code has to be compared before it can be locked.
  turnOn(
    k: Passkeys,
    name: string,
    machines: readonly MachineSummary[],
    created: (again: () => void) => void,
  ): Promise<Exclude<Outcome, 'done'> | TurnedOn>;
  // One Change, one touch, handed to every machine that is there. It is made on the newest state, which
  // a machine is asked for first. The screen that offers it calls look() when it opens: those that said
  // nothing then are not waited for after the press, and the browser's dialog comes sooner.
  change(c: Change, k: Pick<Passkeys, 'touch'>, machines: readonly MachineSummary[]): Promise<Outcome>;
  // Asks this machine anew, hands it what it lacks, and resolves once it has signed that it stands where
  // this browser does: what waits for a Change to arrive, such as proving a share again, goes on from
  // there. With Lock over or never on, once it has signed that it is off. Rejects with the stop where it
  // stands elsewhere, with 'key' for one that stands 'unmet'. While it does not answer this waits, and
  // where many were asked in this minute it waits for room too. Not needed after turnOn(): each machine it
  // names as locked has signed that since, and its shares ended with that.
  taken(machineId: string): Promise<void>;
  // Locks a machine that is not, such as one that was off when Lock came on, or tries again where it
  // failed. No touch. Throws a LockStop: 'key' where the person has to compare its code first.
  lockMachine(machineId: string): Promise<void>;
  // For another passkey of this lock: what to create it with. It is in the set once change() has added
  // it. Not async, for a press must lead to the browser's dialog at once: await look() when the dialog
  // that offers it opens, or a passkey added elsewhere may be overwritten.
  newPasskey(name: string): PublicKeyCredentialCreationOptions;
  // What a tab of its own is given so that it opens one resource exactly when a pane here would. It lets
  // the tab's key, uncompressed P-256, in where the machine is locked, and says only which key to hold
  // the machine to where it is not. 'off': the lock is over, and this machine has signed that it is off:
  // the tab forgets its pin. null: this browser has nothing to say of the machine, for it knows no lock or
  // met the machine only after one was over; that is never "off", and a tab keeps the pin it has. Also for
  // a share, which guest says it is; one of the owner's own machines offered as that throws. Only for an
  // opening the person started or confirmed. Throws a LockStop.
  delegate(
    at: { machineId: string; resource: string; guest?: boolean },
    tabKey: Uint8Array,
  ): Promise<{ handover: Uint8Array } | 'off' | null>;

  // Asks all the machines that are there, and says as soon as it is known whether there is a lock: before
  // Lock is offered, a passkey added or a machine added. The others go on arriving in the view. It is what
  // machines say now and never what this browser remembers. locked: one that is reached has a lock.
  // silent: there are machines, and none was reached that settles it. While no lock is known here there is
  // no key to hold an answer to, so any signed answer counts, a made-up one too: one that says "on" stops
  // Lock from being turned on, as silence would, and one that says "off" is what turning Lock on for the
  // first time has to rest on. Not at page load. quiet: for no press, such as a reminder's
  // or Settings as it opens; it waits for room beside what the person does, and asks none again that
  // answered a moment ago. Throws the 'busy' stop where the control plane takes no more for now,
  // as every method here that asks a machine may: no machine stands otherwise for that.
  look(machines: readonly MachineSummary[], quiet?: boolean): Promise<'none' | 'locked' | 'silent'>;
  // The page's machine list, each time it is read. While machines lack something this browser holds signed,
  // it is sent to those that are there, without a touch. While this browser is locked and none has
  // answered, those that are there are asked, so that a press can go straight to the dialog. While Lock is
  // on, so is a machine nothing was heard from yet: one this browser never met then stands 'key', for only
  // its code can tell whose it is. Otherwise nobody is asked anything: a screen that has to notice a change
  // on a machine asks by look(). All of it waits for room beside what the person does.
  online(machines: readonly MachineSummary[]): void;
  // What a machine being added is told of the lock; null where none is known. Throws the 'unlock' stop
  // while this browser has not made sure that the lock is the owner's.
  forNew(): { id: Uint8Array; head: Uint8Array } | null;
  // A machine this browser has just added, with the key the ceremony showed. Refuses, with the 'key'
  // stop, an ID it knows already by another key.
  added(machineId: string, key: Uint8Array, keyVersion: number): Promise<void>;
  // After the 'key' stop: the code that lem prints on that machine, as the person typed it. False: it
  // is another machine's. The page must never show what it expects.
  trust(machineId: string, code: string): Promise<boolean>;
  // The person removed this machine.
  forget(machineId: string): Promise<void>;
  // After the 'account' stop.
  accept(): Promise<void>;

  // Signed out, or the page is another user's: nothing is shown, signed or stored any more.
  close(): void;
}

export const OFF: LockView = {
  kept: 'none',
  state: 'off',
  until: null,
  checked: false,
  asking: false,
  passkeys: [],
  pending: null,
  lost: null,
  account: false,
  known: false,
  mayRetire: false,
  awaits: false,
  offered: false,
  machines: new Map(),
};

// Whether what stopped a pane is over, as the view shows it.
function righted(v: LockView, machineId: string, was: Stop): boolean {
  const stands = v.machines.get(machineId)?.stands;
  if (was === 'unlock') return v.state === 'open';
  if (was === 'account') return !v.account;
  if (was === 'key') return stands !== undefined && stands !== 'key' && stands !== 'unknown';
  return ['behind', 'fork', 'other', 'ended'].includes(was) && stands === 'locked';
}

// What a pane's connection to one of the owner's machines gets, or to a share, which is shown nothing and
// only refused where it is a machine of the owner's own.
export const forMachine = (lock: Lock, machineId: string, guest = false): ConnectionLock => ({
  before: async () => void (await lock.machine(machineId, null, guest)),
  check: async (named) => void (await lock.machine(machineId, named, guest)),
  answer: (ask) => (guest ? Promise.resolve(undefined) : lock.connection(machineId, ask)),
  refused: async (code) => {
    if (guest) throw new LockStop('refused');
    await lock.heed(machineId, code);
  },
  changed: (was, fn) => {
    const off = lock.subscribe(() => {
      if (!righted(lock.view, machineId, was)) return;
      off();
      fn();
    });
    return off;
  },
  letIn: () => {
    if (!guest) lock.tend(machineId).catch(() => {});
  },
});

// The browser's own dialogs. signal closes them.
export const passkeys = (signal?: AbortSignal): Passkeys => ({
  touch: async (publicKey) => {
    const c = await navigator.credentials.get({ publicKey, signal });
    if (c === null) throw new DOMException('no passkey answered', 'NotAllowedError');
    return c as unknown as Awaited<ReturnType<Touch>>;
  },
  create: async (publicKey) => {
    const c = await navigator.credentials.create({ publicKey, signal });
    if (c === null) throw new DOMException('no passkey was made', 'NotAllowedError');
    return c as unknown as Created;
  },
});

// Tells the password manager, where the browser can. Nothing waits for it or hangs on it.
export const signalGone =
  (rpId: string) =>
  (credentialId: Uint8Array): void => {
    const c = globalThis.PublicKeyCredential as
      { signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void> } | undefined;
    c?.signalUnknownCredential?.({ rpId, credentialId: encodeBase64Url(credentialId) }).catch(() => {});
  };

// Where the page may offer to turn Lock on. Until pop-outs, sharing and every Change work under it,
// staging alone.
export const mayTurnOn = (d: { offered: boolean; staging: boolean }): boolean => d.offered && d.staging;
