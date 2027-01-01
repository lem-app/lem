// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CheckIcon, CircleNotchIcon, KeyIcon } from '@phosphor-icons/react';
import {
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { CommandBox, Dot } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import { Alert, Skeleton } from '@lem/design-system/react/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lem/design-system/react/dialog';
import { useLem, useLock } from '@/app-context';
import { AddButton, CodeLine, NameField, useNewName, type NewName } from '@/components/AddForm';
import { useJoinNetwork } from '@/components/lock/JoinNetwork';
import { UnlockCard } from '@/components/lock/UnlockCard';
import { browserName } from '@/machine/codec';
import { ENROL_TEXT, EnrolFlow, type EnrolState } from '@/machine/link';
import { GAVE_UP } from '@/lib/add-link';
import { useInventory } from '@/lib/inventory';
import { machineUp } from '@/lib/resource-status';
import { machinePath, navigate } from '@/lib/router';
import { tabStorage } from '@/lib/sharing';
import { afterLine, pressOnLine } from '@/session/add-press';
import { stepUp } from '@/session/step-up';
import { forget } from '@/session/waiting';
import { untold } from '@/components/lock/standing';
import { UNSURE_TITLE, UnsureButtons, UnsureText } from '@/components/UnsureCard';
import { STANDING_TEXT } from '@/lock/keeper';
import { useDialogs, type DialogProps } from './controller';

const noop = () => () => {};
const OPENING: EnrolState = { s: 'opening' };

export function Pending({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
      <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
      {children}
    </p>
  );
}

// One flow per round: a new round is a new line or link, the old one stopped.
export function useEnrolFlow(
  round: number,
  begin: (f: EnrolFlow) => Promise<void>,
): { flow: EnrolFlow | null; state: EnrolState } {
  const { api, lock, session } = useLem();
  const [flow, setFlow] = useState<EnrolFlow | null>(null);
  const beginRef = useRef(begin);
  beginRef.current = begin;
  const user = session.user.id;
  const tenant = session.tenant.id;
  const name = useMemo(() => browserName(navigator.userAgent), []);
  useEffect(() => {
    const f = new EnrolFlow(api, name, { user, tenant }, lock);
    setFlow(f);
    void beginRef.current(f);
    return () => f.stop();
  }, [api, lock, name, round, user, tenant]);
  // Unlocked elsewhere on the page, or in another tab.
  const open = useLock().state === 'open';
  useEffect(() => {
    if (open) void flow?.resume();
  }, [flow, open]);
  const state = useSyncExternalStore(flow === null ? noop : (fn) => flow.subscribe(fn), () =>
    flow === null ? OPENING : flow.snapshot,
  );
  return { flow, state };
}

// Back from a step-up the dialog asked for, it opens again: with the line of a machine that waits to be
// added, whether the person signed in or gave up, else with a new one.
export const ADD_MACHINE_RESUME = 'add=machine';

export function AddMachineResume() {
  const dialogs = useDialogs();
  const { session, takeAddTrip } = useLem();
  useEffect(() => {
    const back = afterLine(takeAddTrip(), session);
    const asked = location.search === `?${ADD_MACHINE_RESUME}`;
    if (asked) history.replaceState(history.state, '', location.pathname);
    if (back !== null) dialogs.open({ kind: 'add-machine', back });
    else if (asked) dialogs.open({ kind: 'add-machine' });
  }, [dialogs, takeAddTrip, session]);
  return null;
}

export function AddMachineDialog({ request: { back }, close }: DialogProps<'add-machine'>) {
  const { cfg, session } = useLem();
  const [round, setRound] = useState(0);
  const { flow, state } = useEnrolFlow(round, (f) =>
    round === 0 && back !== undefined ? f.reopen(back.line) : f.start(cfg.installCommand),
  );
  // The press of before the sign-in, until the machine is read again.
  const [going, setGoing] = useState(back?.press === 'goes-on');
  const added = state.s === 'added';
  const machine = state.s === 'confirm' || state.s === 'adding' ? state : null;
  const asked = machine !== null || (state.s === 'opening' && going);
  const form = useId();
  const up = useNewUp(state);
  const join = useJoinNetwork(added ? state.machineId : null);
  const named = useNewName(machine?.hostname ?? null, back?.name);
  const [removing, setRemoving] = useState(back?.remove ?? null);
  const { machines, reload } = useInventory();
  const [notice, setNotice] = useState<string | null>(back?.press === 'gave-up' ? GAVE_UP : null);
  const again = () => {
    setGoing(false);
    setRemoving(null);
    named.setName(null);
    setNotice(null);
    setRound((n) => n + 1);
  };
  // By that name or not at all: one that cannot be looked up may be another machine's.
  const add = () => {
    const known = machines.state === 'ok';
    setNotice(known ? null : ENROL_TEXT.failed);
    named.setName(named.name);
    if (known) void flow?.add(named.name.trim());
    else void reload();
  };
  const listed = machines.state;
  const goOn = useEffectEvent(() => {
    setGoing(false);
    if (listed === 'error') setNotice(ENROL_TEXT.failed);
    else if (named.wrong === null) void flow?.add(named.name.trim(), true);
  });
  useEffect(() => {
    if (going && state.s === 'confirm' && listed !== 'loading') goOn();
  }, [going, state.s, listed]);
  const signIn = (remove: string) => {
    const path = `${location.pathname}?${ADD_MACHINE_RESUME}`;
    const line = flow?.line ?? null;
    if (line === null || !pressOnLine(tabStorage(), session, path, line, named.name.trim(), remove))
      stepUp(tabStorage(), path);
  };
  // Safari's Back shows the page as it was left, with its line.
  useEffect(() => {
    const shown = (e: PageTransitionEvent) => e.persisted && forget(tabStorage(), 'trip');
    window.addEventListener('pageshow', shown);
    return () => window.removeEventListener('pageshow', shown);
  }, []);
  // A press whose sign-in was stopped on its way holds the line: it goes with it.
  useEffect(() => () => forget(tabStorage(), 'trip'), [round]);
  const retryable =
    state.s === 'expired' || state.s === 'bad' || state.s === 'failed' || state.s === 'claimed';

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && close()}
      // A machine waits for the answer: a click beside the dialog does not lose its line.
      dismissOnBackdrop={!asked && state.s !== 'unlock' && state.s !== 'unsure'}
    >
      <DialogHeader>
        <DialogTitle>
          {state.s === 'unsure' ? UNSURE_TITLE : asked ? 'Add this machine?' : 'Add machine'}
        </DialogTitle>
        {!asked && state.s !== 'unsure' && (
          <DialogDescription>
            {added
              ? 'Its terminals and apps open from here.'
              : state.s === 'reauth'
                ? 'Sign in again to add a machine.'
                : 'Run this line in a terminal on the machine. It works once, for 10 minutes.'}
          </DialogDescription>
        )}
      </DialogHeader>
      {state.s !== 'reauth' && state.s !== 'unsure' && (
        <DialogBody className="gap-4">
          <AddMachineBody
            state={state}
            resumed={round === 0 && back !== undefined}
            going={going}
            form={form}
            named={named}
            notice={notice}
            up={up}
            onUnlocked={() => void flow?.resume()}
          />
          {join.text}
        </DialogBody>
      )}
      {state.s === 'unsure' && (
        <DialogBody>
          <UnsureText
            state={state}
            flow={flow}
            removing={removing}
            setRemoving={setRemoving}
            signIn={signIn}
          />
        </DialogBody>
      )}
      <DialogFooter>
        {retryable && (
          <Button variant="outline" onClick={again}>
            New line
          </Button>
        )}
        {state.s === 'reauth' && (
          <Button onClick={() => stepUp(tabStorage(), `${location.pathname}?${ADD_MACHINE_RESUME}`)}>
            <KeyIcon aria-hidden="true" />
            Confirm it&apos;s you
          </Button>
        )}
        {state.s === 'added' ? (
          (join.buttons ?? (
            <>
              <Button variant="outline" onClick={close}>
                Done
              </Button>
              <Button
                onClick={() => {
                  close();
                  navigate(machinePath(state.machineId));
                }}
              >
                Open machine
              </Button>
            </>
          ))
        ) : state.s === 'unsure' ? (
          <UnsureButtons state={state} flow={flow} />
        ) : (
          <Button variant="outline" onClick={close}>
            Close
          </Button>
        )}
        {asked && (
          <AddButton
            form={form}
            name={named.name}
            wrong={named.wrong}
            ready={state.s === 'confirm' && !going}
            onAdd={add}
          />
        )}
      </DialogFooter>
    </Dialog>
  );
}

function AddMachineBody({
  state,
  resumed,
  going,
  form,
  named,
  notice,
  up,
  onUnlocked,
}: {
  state: Exclude<EnrolState, { s: 'unsure' }>;
  resumed: boolean;
  going: boolean;
  form: string;
  named: NewName;
  notice: string | null;
  up: Up;
  onUnlocked: () => void;
}) {
  const card = (code: string | null) => (
    <form id={form} className="flex flex-col gap-4" onSubmit={(e) => e.preventDefault()}>
      <NameField {...named} ready={state.s === 'confirm' && !going} />
      {code !== null && <CodeLine code={code} />}
      {notice !== null && <Alert>{notice}</Alert>}
    </form>
  );
  switch (state.s) {
    case 'opening':
      if (going) return card(null);
      return (
        <div className="flex flex-col gap-3" aria-busy="true">
          <Skeleton className="h-11 rounded-lg" />
          {!resumed && <Pending>Making a line…</Pending>}
        </div>
      );
    case 'waiting':
      return (
        <div className="flex flex-col gap-3">
          <CommandBox command={state.command} wrap />
          <p role="status" className="flex items-center gap-2.5 text-sm text-muted-foreground">
            <Dot tone="amber" pulse />
            Waiting for the machine…
          </p>
        </div>
      );
    case 'unlock':
      return <UnlockCard bare onUnlocked={onUnlocked} />;
    case 'confirm':
    case 'adding':
      return card(state.code);
    case 'added':
      return (
        <>
          <Added name={state.name} />
          <div className="flex flex-col gap-1">
            <NewUp up={up} />
            <NewLocked machineId={state.machineId} />
          </div>
        </>
      );
    case 'reauth':
      return null;
    case 'silent':
    case 'unread':
    case 'removed':
      return <NotListed state={state} />;
    case 'claimed':
      return (
        <Alert variant="destructive">
          <bdi>{state.hostname}</bdi> was already added to Lem.
        </Alert>
      );
    case 'expired':
      return <Alert role="status">This line expired.</Alert>;
    case 'bad':
      return <Alert variant="destructive">{`${ENROL_TEXT.bad} Start again with a new line.`}</Alert>;
    case 'failed':
      return <Alert variant="destructive">{state.text}</Alert>;
  }
}

// What a machine that was sent its answer has instead of a place in the account's list.
export function NotListed({ state }: { state: Extract<EnrolState, { s: 'silent' | 'unread' | 'removed' }> }) {
  const name = <bdi>{state.name}</bdi>;
  return (
    <Alert role="status">
      {state.s === 'silent' && <>{name} has not answered. Look at its terminal.</>}
      {state.s === 'unread' && <>Lem could not check that {name} was added. Look for it in Machines.</>}
      {state.s === 'removed' && <>{name} was removed from your machines.</>}
    </Alert>
  );
}

const UP_TEXT = { connecting: 'Connecting…', online: 'Online', offline: 'Offline' } as const;
type Up = keyof typeof UP_TEXT | null;

// Where the added machine stands. The account's list is read again at each step, and once the machine
// is online the list says it here too.
export function useNewUp(state: EnrolState): Up {
  const inv = useInventory();
  const [read, setRead] = useState(false);
  const reload = useRef(inv.reload);
  reload.current = inv.reload;
  const up = state.s === 'added' ? state.up : null;
  useEffect(() => {
    if (up === null) return;
    let live = true;
    void reload.current().then(() => live && setRead(up === 'online'));
    return () => {
      live = false;
    };
  }, [up]);
  const listed = read && state.s === 'added' ? inv.machine(state.machineId) : undefined;
  return listed === undefined ? up : machineUp(listed) ? 'online' : 'offline';
}

export function NewUp({ up }: { up: Up }) {
  if (up === null) return null;
  return (
    <p role="status" data-testid="new-up" className="flex items-center gap-1.5 text-sm text-muted-foreground">
      <Dot
        tone={up === 'online' ? 'green' : up === 'connecting' ? 'amber' : 'grey'}
        pulse={up === 'connecting'}
      />
      {UP_TEXT[up]}
    </p>
  );
}

export const ASK_AGAIN_MS = 4_000;
export const SLOW_MS = 20_000;
export const NEW_TEXT = 'Waiting for the machine to answer';

// Under Lock, where the new machine stands, by its own signed word.
export function NewLocked({ machineId }: { machineId: string }) {
  const { lock } = useLem();
  const view = useLock();
  const [slow, setSlow] = useState(false);
  const on = view.state !== 'off' && !untold(view);
  const stands = view.machines.get(machineId)?.stands ?? 'offline';
  const answered = stands !== 'offline';
  useEffect(() => {
    if (!on || answered) return;
    // It has yet to start and connect: one question now would find nobody, and no other would follow.
    // A call does not end while it is silent, so the next one does not wait for it.
    const ask = () => void lock.taken(machineId).catch(() => {});
    ask();
    const again = setInterval(ask, ASK_AGAIN_MS);
    const late = setTimeout(() => setSlow(true), SLOW_MS);
    return () => {
      clearInterval(again);
      clearTimeout(late);
    };
  }, [lock, machineId, on, answered]);
  if (!on) return null;
  return (
    <p role="status" data-testid="new-locked" className="text-sm text-muted-foreground">
      {answered || slow ? STANDING_TEXT[stands] : NEW_TEXT}
    </p>
  );
}

export function Added({ name }: { name: string }) {
  return (
    <div role="status" className="flex items-center gap-3 rounded-lg border border-border bg-subtle p-3.5">
      <span
        aria-hidden="true"
        className="grid size-9 shrink-0 place-items-center rounded-full bg-green-600 text-white"
      >
        <CheckIcon className="size-4" weight="bold" />
      </span>
      <p className="min-w-0 text-sm">
        <bdi className="block truncate font-medium">{name}</bdi>
        <span className="text-muted-foreground">Added to your machines</span>
      </p>
    </div>
  );
}
