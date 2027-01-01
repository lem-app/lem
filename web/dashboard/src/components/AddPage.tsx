// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine's own link, opened here: its secret was moved out of the address before the page sent
// anything (main.tsx). The machine is named from its own sealed message, and added only when the
// person says so; nothing is done on load.

import { CheckIcon, CircleNotchIcon, HardDrivesIcon } from '@phosphor-icons/react';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert, Card } from '@lem/design-system/react/card';
import { stepUpUrl } from '@/api/client';
import { useLem } from '@/app-context';
import { AddButton, CodeLine, NameField, useNewName } from '@/components/AddForm';
import { NewLocked, NewUp, NotListed, useEnrolFlow, useNewUp } from '@/components/dialogs/AddMachineDialog';
import { useJoinNetwork } from '@/components/lock/JoinNetwork';
import { UnlockCard } from '@/components/lock/UnlockCard';
import { UNSURE_TITLE, UnsureButtons, UnsureText } from '@/components/UnsureCard';
import { ENROL_TEXT, type EnrolFlow, type EnrolState } from '@/machine/link';
import { ADD_PATH, addLink, forgetAddLink, GAVE_UP } from '@/lib/add-link';
import { useInventory } from '@/lib/inventory';
import { machinePath, navigate } from '@/lib/router';
import { leavePage, tabStorage } from '@/lib/sharing';
import { afterAdd, pressAdd } from '@/session/add-press';
import { forget } from '@/session/waiting';

export const ADD_TEXT = {
  none: 'Open the link from your terminal again.',
  expired: 'This link expired or was used. Run lem enroll on the machine for a new one.',
  gaveUp: GAVE_UP,
  bad: `${ENROL_TEXT.bad} Run lem enroll on the machine for a new link.`,
} as const;

// Where the link is done with, added or not: it opens nothing more, so the tab keeps no secret.
const DONE: ReadonlySet<EnrolState['s']> = new Set([
  'added',
  'silent',
  'unread',
  'removed',
  'claimed',
  'expired',
  'bad',
  'failed',
]);

export function AddPage() {
  const { session } = useLem();
  const [link] = useState(() => addLink(tabStorage()));
  const account = session.user.email ?? session.user.name;
  if (link === null)
    return (
      <Frame>
        <Alert role="status">{ADD_TEXT.none}</Alert>
      </Frame>
    );
  return <AddLink link={link} account={account} />;
}

function AddLink({ link, account }: { link: { rid: Uint8Array; secret: Uint8Array }; account: string }) {
  const inv = useInventory();
  const { session, takeAddTrip } = useLem();
  const [round, setRound] = useState(0);
  const { flow, state } = useEnrolFlow(round, (f: EnrolFlow) => f.open(link.rid, link.secret));
  const up = useNewUp(state);
  const join = useJoinNetwork(state.s === 'added' ? state.machineId : null);
  const s = state.s;
  const rid = encodeBase64Url(link.rid);
  const [came] = useState(() => afterAdd(takeAddTrip(), session, rid));
  // pressed: here or before this load, and goes on once the link and the machines are read. leaving: to
  // sign in for it.
  const [going, setGoing] = useState<'pressed' | 'leaving' | null>(
    came?.press === 'goes-on' ? 'pressed' : null,
  );
  const [notice, setNotice] = useState<string | null>(came?.press === 'gave-up' ? ADD_TEXT.gaveUp : null);
  const signedIn = useRef(came?.press === 'goes-on');
  const machine = useRef<{ hostname: string; code: string } | null>(null);
  if (state.s === 'confirm' || state.s === 'adding') machine.current = state;
  const hostname = machine.current?.hostname ?? null;
  const { name, wrong, setName } = useNewName(hostname, came?.name);
  const [removing, setRemoving] = useState(came?.remove ?? null);

  const signIn = (remove?: string) => {
    if (!pressAdd(tabStorage(), session, rid, name.trim(), remove)) leavePage.to(stepUpUrl(ADD_PATH));
  };
  const leave = () => {
    setGoing('leaving');
    signIn();
  };
  // The link is read again: the flow may be over.
  const backToCard = (why: string) => {
    forget(tabStorage(), 'trip');
    setGoing(null);
    setRemoving(null);
    setNotice(why);
    setRound((n) => n + 1);
  };
  const follow = useEffectEvent((now: EnrolState['s']) => {
    if (now !== 'reauth') return;
    // A press signs in once: refused after it, the page would come and go by itself.
    if (signedIn.current) {
      signedIn.current = false;
      backToCard(ENROL_TEXT.failed);
    } else leave();
  });
  const listed = inv.machines.state;
  // By that name or not at all: one that is taken, or cannot be looked up, is the person's to settle.
  const goOn = useEffectEvent(() => {
    setGoing(null);
    if (listed === 'error') setNotice(ENROL_TEXT.failed);
    else if (wrong === null) void flow?.add(name.trim(), removing !== null);
  });
  // Safari's Back shows the page as it was left.
  const onShown = useEffectEvent((e: PageTransitionEvent) => {
    if (!e.persisted) return;
    if (going === 'leaving') backToCard(ADD_TEXT.gaveUp);
    else forget(tabStorage(), 'trip');
  });

  useEffect(() => {
    if (DONE.has(s)) forgetAddLink(tabStorage());
    follow(s);
  }, [s]);
  useEffect(() => {
    if (going === 'pressed' && s === 'confirm' && listed !== 'loading') goOn();
  }, [going, s, listed]);
  useEffect(() => {
    const shown = (e: PageTransitionEvent) => onShown(e);
    window.addEventListener('pageshow', shown);
    return () => window.removeEventListener('pageshow', shown);
  }, []);

  const add = () => {
    setNotice(null);
    setName(name);
    if (listed === 'error') void inv.reload();
    if (session.step_up_fresh) setGoing('pressed');
    else leave();
  };

  const ready = s === 'confirm' && going === null;
  const card = (
    <Frame>
      <MachineMark />
      <h1 className="text-xl font-semibold tracking-tight">Add this machine?</h1>
      <form className="flex flex-col gap-5" onSubmit={(e) => e.preventDefault()}>
        <NameField name={name} wrong={wrong} setName={setName} ready={ready} />
        {machine.current !== null && <CodeLine code={machine.current.code} />}
        <div className="flex flex-col gap-1.5 text-sm">
          <span className="text-[13px] font-medium leading-none text-secondary-foreground">Account</span>
          <bdi className="break-words">{account}</bdi>
        </div>
        {notice !== null && <Alert>{notice}</Alert>}
        <AddButton
          name={name}
          wrong={wrong}
          ready={ready}
          action={session.step_up_fresh ? 'Add' : 'Sign in and add'}
          size="lg"
          className="w-full sm:w-auto sm:self-end"
          onAdd={add}
        />
      </form>
    </Frame>
  );

  switch (state.s) {
    case 'opening':
      if (going !== null) return card;
      return (
        <Frame>
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
            Reading the link…
          </p>
        </Frame>
      );
    case 'unlock':
      return (
        <Frame>
          <UnlockCard bare onUnlocked={() => void flow?.resume()} />
        </Frame>
      );
    case 'unsure':
      return (
        <Frame>
          <h1 className="text-xl font-semibold tracking-tight">{UNSURE_TITLE}</h1>
          <UnsureText
            state={state}
            flow={flow}
            removing={removing}
            setRemoving={setRemoving}
            signIn={signIn}
          />
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <UnsureButtons state={state} flow={flow} />
          </div>
        </Frame>
      );
    case 'confirm':
    case 'adding':
    case 'reauth':
      return card;
    case 'added':
      return (
        <Frame>
          <MachineMark done />
          <h1 className="text-xl font-semibold tracking-tight break-words">
            Added <bdi className="font-mono">{state.name}</bdi>
          </h1>
          <div className="-mt-3 flex flex-col gap-1">
            <NewUp up={up} />
            <NewLocked machineId={state.machineId} />
          </div>
          {join.text}
          {join.buttons === null ? (
            <Button
              size="lg"
              className="w-full sm:w-auto sm:self-end"
              onClick={() => navigate(machinePath(state.machineId))}
            >
              Open machine
            </Button>
          ) : (
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">{join.buttons}</div>
          )}
        </Frame>
      );
    case 'silent':
    case 'unread':
    case 'removed':
      return (
        <Frame>
          <NotListed state={state} />
        </Frame>
      );
    case 'claimed':
      return (
        <Frame>
          <Alert role="status">
            <bdi>{state.hostname}</bdi> was already added to Lem.
          </Alert>
        </Frame>
      );
    case 'expired':
      return (
        <Frame>
          <Alert role="status">{ADD_TEXT.expired}</Alert>
        </Frame>
      );
    case 'bad':
      return (
        <Frame>
          <Alert variant="destructive">{ADD_TEXT.bad}</Alert>
        </Frame>
      );
    case 'failed':
      return (
        <Frame>
          <Alert variant="destructive">{state.text}</Alert>
        </Frame>
      );
    case 'waiting':
      return null;
  }
}

function MachineMark({ done = false }: { done?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={
        done
          ? 'grid size-12 place-items-center rounded-xl bg-green-600 text-white'
          : 'grid size-12 place-items-center rounded-xl border border-border bg-subtle text-foreground'
      }
    >
      {done ? <CheckIcon className="size-6" weight="bold" /> : <HardDrivesIcon className="size-6" />}
    </span>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto flex w-full max-w-md flex-col pt-4 md:pt-16">
      <Card className="flex flex-col gap-5 p-6 md:p-8">{children}</Card>
    </div>
  );
}
