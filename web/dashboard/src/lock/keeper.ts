// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The one place where the page decides about Lock: which machine key it believes, and what it shows a
// machine. Everything else asks here. The control plane relays all of it and is believed in none of
// it: a code is a hint of what to ask next, and only what a passkey, this browser or a machine it
// knows has signed changes anything.

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { HeldSecret, OperationOutcome } from '@/api/operations';
import type { HostKey, LockCode, MachineSummary, OperationDoc } from '@/api/types';
import type { AskDeps } from './ask';
import type { News } from './news';
import type { Created } from './passkey';
import type { NamesKeyStore } from './passkey-names';
import type { KnownMachine, LockStore, Offer } from './store';
import type { Passkey } from './statements';
import type { ConnectionAsk, ConnectionLock } from './tab';
import type { Touch } from './touch';
import type { Trusting } from './trust';

import { LockStop, STOP_TEXT, type Stop } from './stop';
import { keepTransports, transportBits } from './transports';

export type { News } from './news';
export type { Offer } from './store';
export { cardStop, LockStop, STOP_TEXT, type CardStop, type Stop } from './stop';

// What a person is told of a machine. Locked and not locked are its own signed word, under the key this
// browser knows it by; before it was asked on this visit, its last. changed: it last answered under another
// key, which nothing here goes by. offline: it is not there, did not answer, or was never heard. One too
// old for Lock can sign nothing: it is called not locked by the control plane's word, and nothing but the
// row goes by that.
export type Standing = 'locked' | 'unlocked' | 'offline' | 'changed';

export const STANDING_TEXT: Record<Standing, string> = {
  locked: 'Locked',
  unlocked: 'Not locked',
  offline: 'Offline',
  changed: 'Machine key changed',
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
  stands: Standing;
  // The last thing it signed was that it is off, also while it is offline: another browser may have locked it
  // since. That it stands open now is stands, and only that.
  off: boolean;
  // The last thing it signed was that it has a lock, also while it is offline. Neither: it was never heard.
  on: boolean;
  // It was last heard on a lock, and has not signed for the newest there is here: whom that shut out may
  // still get in. For the passkeys' rows, and never a word for the machine.
  behind: boolean;
  // Nothing from here brings it along: it took other Changes, refused these, or cannot read or write its own.
  stuck: boolean;
  // Stuck, for it took other Changes of this very lock: its own signed history says so.
  split: boolean;
  // Stuck, for it signed that it has this lock in a state this browser does not know, and no history that
  // leads there has come. Whoever answers in a machine's name can bring that about.
  unread: boolean;
  // Stuck, for it cannot write what it is handed.
  unwritable: boolean;
  // Of a split one: the same for all machines in that state, and the passkeys that open them.
  branch: { id: string; passkeys: readonly Passkey[] } | null;
  // It has another lock than this browser: unlock(k, machineId) goes over to it.
  other: boolean;
  // What it told on this visit; another array with each report, and only then. Null is never "none": it has
  // not told, its engine does not, or it could not read them. sharesCut: there are more than it told, and
  // those in force came first.
  shares: readonly MachineShare[] | null;
  sharesCut: boolean;
}

export interface PasskeyView extends Passkey {
  // What the owner calls it, or nothing: it has no name, or this browser cannot read it now. was: what it was
  // called first, where that is something else.
  name: string;
  was: string;
  // adding, removing, renaming: signed here, and no machine has shown that it took it. removed: gone from the
  // lock, and still listed for as long as a machine in acceptedBy may let it in: each that has not signed
  // for the removal, also one that was never heard here.
  // apart: it was never in the lock as this browser has it, and is on the branch of a split machine.
  state: 'in' | 'adding' | 'removing' | 'renaming' | 'removed' | 'apart';
  acceptedBy: readonly string[];
  // The pass this browser holds was signed with it. Of its use anywhere else nothing is known.
  usedHere: boolean;
}

// name: one that isLabel takes. An empty one for an added passkey is none.
export type Change =
  | { add: Passkey; name: string }
  | { rename: Uint8Array; name: string }
  | { remove: Uint8Array }
  | { signOut: true }
  | { off: true };

export type ChangeKind = 'add' | 'rename' | 'remove' | 'signOut' | 'off';

// How a press ended. All but 'done' and 'lost' left everything as it was, with nothing signed sent.
export type Outcome =
  // Signed. What has become of it on each machine is in the view, and nowhere else.
  | 'done'
  // The dialog was closed, or ran out of time, or the signal ended it.
  | 'declined'
  // The same, while a passkey was being made.
  | 'not-made'
  // The device has no fingerprint, face, PIN or password to ask for.
  | 'no-screen-lock'
  // A passkey of another lock answered, or one that is no longer in this lock.
  | 'other-passkey'
  | 'removed'
  // As declined, and each passkey of the lock is one that only the browser or computer it was made in has.
  | 'elsewhere'
  // The passkey did not show which lock it is of. The next press makes it.
  | 'again'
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
  // No name can be given now: LockView.names says why.
  | 'no-names'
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
  // It cannot be read.
  | 'unreadable'
  // No lock of this account was ever known here.
  | 'none'
  // One is or was; state says which. Right from the first render, by being anything but none.
  | 'known';

export interface LockView {
  kept: Kept;
  // What to say where it cannot be read.
  unread: Extract<Stop, 'storage' | 'newer'>;
  // off: no lock is known here, or the one that was is over. locked: there is one, and this browser has no
  // pass that is good now, also where the one kept here is over and a machine has another. open: it has.
  state: 'off' | 'locked' | 'open';
  // Whether the person trusts this browser. Where not, a pass ends with the sign-in, after 12 hours at most.
  trusted: boolean;
  // The pass's end by this browser's own store, in Unix seconds, while open.
  until: number | null;
  // A machine has signed a report since this page opened. Before that all below is as it was last.
  checked: boolean;
  // Machines are being asked now, so one that has not answered may still do so.
  asking: boolean;
  // Empty until this browser holds the chain itself.
  passkeys: readonly PasskeyView[];
  // A Change of this browser's that no machine has shown it took.
  pending: ChangeKind | null;
  // What this browser's last Change was, where another took its place: nothing of it happened. Until the
  // next change().
  lost: ChangeKind | null;
  // What stands in the way of giving a passkey a name. waitsFor: machines of a lock without names that have
  // not said that they read one with them; handed it, they would let nobody in. away: the lock has names, and
  // no machine that knows them has told this browser.
  names: { waitsFor: readonly string[]; away: 'offline' | 'none' | null };
  // A passkey worth adding, that the person has not answered for yet. One at a time.
  offer: Offer | null;
  // This browser knows the lock of another account, and the person has not said that this one is meant.
  account: boolean;
  // The lock kept here may be one nobody can use any more: a machine it was on has signed that it has it
  // no more, and none that answers has any. turnOn() then makes another in its place.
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
  // What became of the lock since the person last looked at it in this browser, by the history it checked.
  news: News | null;
  // The passkeys in that news, and those the person went to look at since this page opened, by ID as text.
  fresh: readonly string[];
  // The news the person asked to see, until Lock in Settings has shown it.
  reviewing: News | null;
}

// The most passkeys a lock can have.
export const MOST = 8;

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
  trust: Trusting;
  // Runs one operation, proven like any other.
  run: (machineId: string, doc: OperationDoc) => Promise<OperationOutcome>;
  // What opens the names of a lock's passkeys, for as long as this browser is signed in.
  names: NamesKeyStore;
  // The machine's operation secret, asked for where this page has none yet.
  secret: (machineId: string) => Promise<HeldSecret>;
  // A passkey opens nothing any more: the password manager may drop it.
  gone?: (credentialId: Uint8Array) => void;
  // One of its passkeys turned this lock off, and no machine has it any more. at: when, in Unix seconds, where
  // this browser did it.
  old?: (lockId: Uint8Array, at: number | null) => void;
  // Whether this device can make a passkey of its own.
  makesHere?: () => Promise<boolean>;
  // The machine has another secret than when it was last heard, so what this page kept of the old one opens
  // nothing there, and the machine cannot say so: it would only stay silent. Seen by the lock key in its
  // report, a public key made from the secret, which is 32 random bytes: whoever reads it can test no
  // guess, and learns only that the secret changed, as the epoch beside every sealed secret says already.
  renewed?: (machineId: string) => void;
  // The person has just said that they do not trust this browser: what it keeps of this machine from before
  // goes too.
  untrusted?: (machineId: string) => void;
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
  // From here on, only after a person's press. Only unlock, turnOn and change raise a passkey dialog.

  // One touch: this browser's next pass, or its first. No dialog, and 'no-machine', unless a machine has
  // answered on this visit; where none was asked yet, it asks first. machineId: the machine it is pressed
  // for. Where that one has another lock than this browser, and anywhere where the lock kept here is over,
  // it goes over to the other. The passkey must name that lock, and one that was left is never gone back to.
  unlock(k: Pick<Passkeys, 'touch'>, machineId?: string): Promise<Outcome>;
  // Two touches: a new passkey, and its first use. Nothing is locked before the second. name: what the
  // password manager shows beside the passkey. created: the passkey is there, and the second touch
  // waits for a press of its own, which calls again with what it is to be called. A lock that was made is no
  // machine locked: each is named in the answer, and shows in the view as soon as it is locked. In a browser
  // the person does not trust the passkey is asked for on another device.
  turnOn(
    k: Passkeys,
    name: string,
    machines: readonly MachineSummary[],
    created: (again: (name?: string) => void, passkey: Passkey) => void,
  ): Promise<Exclude<Outcome, 'done'> | TurnedOn>;
  // One Change, one touch, handed to every machine that is there. It is made on the newest state, which
  // a machine is asked for first. The screen that offers it calls look() when it opens: those that said
  // nothing then are not waited for after the press, and the browser's dialog comes sooner.
  change(c: Change, k: Pick<Passkeys, 'touch'>, machines: readonly MachineSummary[]): Promise<Outcome>;
  // Asks this machine anew, hands it what it lacks, and resolves once it has signed that it stands where
  // this browser does: what waits for a Change to arrive, such as proving a share again, goes on from
  // there. With Lock over or never on, once it has signed that it is off. Rejects with the stop where it
  // stands elsewhere. While it does not answer this waits. Not needed after turnOn(): each machine it
  // names as locked has signed that since, and its shares ended with that.
  taken(machineId: string): Promise<void>;
  // Locks a machine that is not, such as one that was off when Lock came on, or tries again where it
  // failed. No touch. Throws a LockStop.
  lockMachine(machineId: string): Promise<void>;
  // For another passkey of this lock: what to create it with. It is in the set once change() has added
  // it. Not async, for a press must lead to the browser's dialog at once: await look() when the dialog
  // that offers it opens, or a passkey added elsewhere may be overwritten.
  // here: on this device only. In a browser the person does not trust, never on this device.
  newPasskey(name: string, here?: boolean): PublicKeyCredentialCreationOptions;
  // It is there. Await this before change(): from here until leave() no other page takes it for a leftover.
  // here: this device has it, which answers the offer once it is added.
  made(credentialId: Uint8Array, here: boolean): Promise<void>;
  // The person is done with it, added or not. True where nothing signed has it in: the password manager is
  // told that it opens nothing. False: a machine may have it, now or later, and what the machines sign for
  // decides.
  leave(credentialId: Uint8Array): boolean;
  // The same for the one turnOn() made. Until then another turnOn() goes on with it.
  leaveNew(): void;
  // The person wants to hear no more of this offer.
  answered(o: Offer): void;
  // What a tab of its own is given so that it opens one resource exactly when a pane here would. It lets
  // the tab's key, uncompressed P-256, in where the machine is locked, and says only which key to hold
  // the machine to where it is not. 'off': the lock is over, and this machine has signed that it is off:
  // the tab forgets its pin. null: this browser has nothing to say of the machine, for it knows no lock or
  // never met the machine, or the machine is too old; that is never "off", and a tab keeps the pin it has. Also for
  // a share, which guest says it is; one of the owner's own machines offered as that throws. Only for an
  // opening the person started or confirmed. Throws a LockStop.
  delegate(
    at: { machineId: string; resource: string; guest?: boolean },
    tabKey: Uint8Array,
  ): Promise<{ handover: Uint8Array } | 'off' | null>;

  // Asks all the machines that are there, and says as soon as it is known whether there is a lock: before
  // Lock is offered, a passkey added or a machine added. The others go on arriving in the view. It is what
  // machines say now and never what this browser remembers. locked: one that is reached has a lock.
  // silent: there are machines, and none answered that settles it. While no lock is known here a made-up
  // answer counts like any other: one that says "on" stops Lock from being turned on, as silence would, and
  // one that says "off" is what turning Lock on for the first time has to rest on. Not at page load. Throws
  // 'old' where every machine that is there is too old for Lock, and 'busy' where the control plane takes no
  // more for now, as every method here that asks a machine may: no machine stands otherwise for that.
  // each: 'none' only where every one of them that is there said so, under the key it is held to.
  look(machines: readonly MachineSummary[], each?: boolean): Promise<'none' | 'locked' | 'silent'>;
  // The page's machine list, each time it is read. While machines lack something this browser holds signed,
  // it is sent to those that are there, without a touch. While this browser is locked and none has
  // answered, those that are there are asked, so that a press can go straight to the dialog. While Lock is
  // on, so is a machine nothing was heard from yet, and each that has the lock and was not heard itself for
  // an hour, for what other browsers did meanwhile. Otherwise nobody is asked anything: a screen that has to
  // notice a change on a machine asks by look().
  online(machines: readonly MachineSummary[]): void;
  // What a machine being added is told of the lock; null where none is known. Throws the 'unlock' stop
  // while this browser has not made sure that the lock is the owner's.
  forNew(): { id: Uint8Array; head: Uint8Array } | null;
  // A machine this browser has just added, with the key the ceremony showed. Refuses, with the 'identity'
  // stop, an ID it knows already by another key.
  added(machineId: string, key: Uint8Array, keyVersion: number): Promise<void>;
  // The code that lem prints on that machine, as the person typed it. Nothing waits for it: a machine is
  // known by the first key it is seen with. It tells whether that is the machine's own, and takes a key that
  // changed. False: it is another machine's. The page must never show what it expects.
  trust(machineId: string, code: string): Promise<boolean>;
  // The person removed this machine.
  forget(machineId: string): Promise<void>;
  // After the 'account' stop.
  accept(): Promise<void>;
  // The person pressed on this news, here and for this browser alone. marked: they went to look at it.
  saw(news: News, marked?: boolean): Promise<void>;
  // They want to see it: Lock in Settings says saw() once it is on screen there.
  review(news: News): void;

  // Signed out, or the page is another user's: nothing is shown, signed or stored any more.
  close(): void;
}

export const OFF: LockView = {
  kept: 'none',
  unread: 'storage',
  state: 'off',
  trusted: true,
  until: null,
  checked: false,
  asking: false,
  passkeys: [],
  pending: null,
  lost: null,
  names: { waitsFor: [], away: null },
  offer: null,
  account: false,
  mayRetire: false,
  awaits: false,
  offered: false,
  machines: new Map(),
  news: null,
  fresh: [],
  reviewing: null,
};

const AT_MACHINE: readonly Stop[] = ['unlock', 'stuck', 'ended', 'old'];

// Lock was taken off at the machine: it lets this browser in as it is.
const letsIn = (m: MachineView | undefined): boolean => m?.off === true && m.stands === 'unlocked';

// Whether the page may ask this machine for something that no person pressed for.
export const mayAsk = (v: LockView, machineId: string): boolean =>
  v.kept !== 'loading' &&
  v.kept !== 'unreadable' &&
  (v.state !== 'locked' || letsIn(v.machines.get(machineId)));

// Whether what stopped a pane is over, as the view shows it.
function righted(v: LockView, machineId: string, was: Stop): boolean {
  const m = v.machines.get(machineId);
  if (letsIn(m) && AT_MACHINE.includes(was)) return true;
  // It stopped for this machine's own lock where that is another than this browser is open for.
  if (was === 'unlock') return v.state === 'open' && m?.other !== true;
  if (was === 'account') return !v.account;
  return AT_MACHINE.includes(was) && m?.stands === 'locked' && !m.behind && !m.other;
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
    const stands = () => lock.view.machines.get(machineId)?.stands;
    let changed = stands() === 'changed';
    const off = lock.subscribe(() => {
      changed ||= stands() === 'changed';
      const verified = was === 'identity' && changed && (stands() === 'locked' || stands() === 'unlocked');
      if (!verified && !righted(lock.view, machineId, was)) return;
      off();
      fn();
    });
    return off;
  },
});

// A browser that has none of this answers null, or has nobody to ask.
const noAnswer = (what: string) =>
  new DOMException(
    what,
    globalThis.PublicKeyCredential === undefined ? 'NotSupportedError' : 'NotAllowedError',
  );
function credentials(): CredentialsContainer {
  const c = navigator.credentials as CredentialsContainer | undefined;
  if (c === undefined) throw noAnswer('no passkeys here');
  return c;
}

// Which side of a split is the owner's no browser can tell, so nothing here says what to do with the machine.
export function stopText(what: Stop, view: Pick<LockView, 'machines'>, machineId: string): string {
  const m = view.machines.get(machineId);
  if (what !== 'stuck' || m === undefined) return STOP_TEXT[what];
  if (m.split) return 'This machine has different passkeys than this browser. Compare them in Settings.';
  if (m.unread) return "This machine's passkeys could not be checked.";
  if (m.unwritable) return 'This machine cannot save changes. Check its disk.';
  return STOP_TEXT.stuck;
}

// The browser's own dialogs. signal closes them.
export const passkeys = (signal?: AbortSignal): Passkeys => ({
  touch: async (publicKey) => {
    const c = await credentials().get({ publicKey, signal });
    if (c === null) throw noAnswer('no passkey answered');
    return c as unknown as Awaited<ReturnType<Touch>>;
  },
  create: async (publicKey) => {
    const c = await credentials().create({ publicKey, signal });
    if (c === null) throw noAnswer('no passkey was made');
    const made = c as unknown as Created;
    keepTransports({
      credentialId: new Uint8Array(made.rawId),
      transports: transportBits(made.response.getTransports?.() ?? []),
    });
    return made;
  },
});

// By the capability that means this device alone: passkeyPlatformAuthenticator is also true where only a
// phone can be reached. Only a plain yes counts.
export async function makesHere(): Promise<boolean> {
  try {
    const all = await PublicKeyCredential.getClientCapabilities();
    return all['userVerifyingPlatformAuthenticator'] === true;
  } catch {
    return false;
  }
}

// Tells the password manager, where that is safe. Nothing waits for it or hangs on it. Apple's may delete a
// passkey of another lock with the one named, on every device of the account (WebKit bugs 302624 and 322267),
// and each browser may reach it but Chromium's own, which alone have userAgentData.
export const signalGone =
  (rpId: string) =>
  (credentialId: Uint8Array): void => {
    if (!('userAgentData' in navigator)) return;
    const c = globalThis.PublicKeyCredential as
      { signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void> } | undefined;
    c?.signalUnknownCredential?.({ rpId, credentialId: encodeBase64Url(credentialId) }).catch(() => {});
  };

// Changes what the password manager calls the passkeys of one lock, whose ID is their user ID. It deletes
// nothing.
export const signalName =
  (rpId: string) =>
  (lockId: Uint8Array, name: string): void => {
    const c = globalThis.PublicKeyCredential as
      | {
          signalCurrentUserDetails?: (o: {
            rpId: string;
            userId: string;
            name: string;
            displayName: string;
          }) => Promise<void>;
        }
      | undefined;
    c?.signalCurrentUserDetails?.({ rpId, userId: encodeBase64Url(lockId), name, displayName: name }).catch(
      () => {},
    );
  };
