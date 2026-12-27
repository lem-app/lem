// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine's own link, opened here: its secret was moved out of the address before the page sent
// anything (main.tsx). The machine is named from its own sealed message, and added only when the
// person says so; nothing is done on load.

import { CheckIcon, CircleNotchIcon, HardDrivesIcon, PlusIcon } from '@phosphor-icons/react';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { stepUpUrl } from '@/api/client';
import { useLem } from '@/app-context';
import {
  NewLocked,
  UnsureButtons,
  UNSURE_TEXT,
  useEnrolFlow,
  useSameName,
} from '@/components/dialogs/AddMachineDialog';
import { UNTOLD } from '@/components/lock/standing';
import { UnlockCard } from '@/components/lock/UnlockCard';
import { Button } from '@/components/ui/button';
import { Alert, Card } from '@/components/ui/card';
import { ENROL_TEXT, type EnrolFlow, type EnrolState } from '@/machine/link';
import { ADD_PATH, addLink, forgetAddLink } from '@/lib/add-link';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import { machinePath, navigate } from '@/lib/router';
import { leavePage, tabStorage } from '@/lib/sharing';
import { afterAdd, pressAdd } from '@/session/add-press';
import { forget } from '@/session/waiting';

export const ADD_TEXT = {
  none: 'Open the link from your terminal again.',
  expired: 'This link expired or was used. Run lem enroll on the machine for a new one.',
  gaveUp: 'You did not sign in. Nothing was added.',
  bad: `${ENROL_TEXT.bad} Run lem enroll on the machine for a new link.`,
} as const;

// Where the link is done with, added or not: it opens nothing more, so the tab keeps no secret.
const DONE: ReadonlySet<EnrolState['s']> = new Set(['added', 'claimed', 'expired', 'bad', 'failed']);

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
  const reload = useRef(inv.reload);
  reload.current = inv.reload;
  const s = state.s;
  const rid = encodeBase64Url(link.rid);
  const [came] = useState(() => afterAdd(takeAddTrip(), session, rid));
  // pressed: before this load, and goes on once the link is read. leaving: to sign in for it.
  const [going, setGoing] = useState<'pressed' | 'leaving' | null>(came === 'goes-on' ? 'pressed' : null);
  const [notice, setNotice] = useState<string | null>(came === 'gave-up' ? ADD_TEXT.gaveUp : null);
  const signedIn = useRef(came === 'goes-on');
  const machine = useRef<{ hostname: string; fingerprint: string } | null>(null);
  if (state.s === 'confirm' || state.s === 'adding') machine.current = state;
  const { armed, guard, say } = useArming(s);
  const sameName = useSameName(machine.current?.hostname ?? null);

  const leave = () => {
    setGoing('leaving');
    if (!pressAdd(tabStorage(), session, rid)) leavePage.to(stepUpUrl(ADD_PATH));
  };
  // The link is read again: the flow may be over.
  const backToCard = (why: string) => {
    forget(tabStorage(), 'trip');
    setGoing(null);
    setNotice(why);
    setRound((n) => n + 1);
  };
  const follow = useEffectEvent((now: EnrolState['s']) => {
    if (now === 'confirm' && going === 'pressed') void flow?.add();
    if (now !== 'reauth') return;
    // A press signs in once: refused after it, the page would come and go by itself.
    if (signedIn.current) {
      signedIn.current = false;
      backToCard(ENROL_TEXT.failed);
    } else leave();
  });
  // Safari's Back shows the page as it was left.
  const onShown = useEffectEvent((e: PageTransitionEvent) => {
    if (e.persisted && going === 'leaving') backToCard(ADD_TEXT.gaveUp);
  });

  useEffect(() => {
    if (DONE.has(s)) forgetAddLink(tabStorage());
    if (s === 'added') void reload.current();
    follow(s);
  }, [s]);
  useEffect(() => {
    const shown = (e: PageTransitionEvent) => onShown(e);
    window.addEventListener('pageshow', shown);
    return () => window.removeEventListener('pageshow', shown);
  }, []);

  const add = () => {
    setNotice(null);
    if (session.step_up_fresh) void flow?.add();
    else leave();
  };

  switch (state.s) {
    case 'opening':
      return (
        <Frame>
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
            {going === null ? 'Reading the link…' : 'Adding…'}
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
          <h1 className="text-xl font-semibold tracking-tight">{UNTOLD}</h1>
          <p className="-mt-2 text-sm text-muted-foreground">{UNSURE_TEXT}</p>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <UnsureButtons flow={flow} />
          </div>
        </Frame>
      );
    case 'confirm':
    case 'adding':
    case 'reauth': {
      const ready = state.s === 'confirm' && going === null;
      return (
        <Frame>
          <MachineMark />
          <h1 className="text-xl font-semibold tracking-tight text-balance break-words">
            Add <bdi className="font-mono">{machine.current?.hostname}</bdi> to <bdi>{account}</bdi>?
          </h1>
          {sameName && (
            <p className="-mt-2 font-mono text-sm text-muted-foreground" data-testid="add-fingerprint">
              {machine.current?.fingerprint}
            </p>
          )}
          {notice !== null && <Alert>{notice}</Alert>}
          <Button
            size="lg"
            className="w-full"
            disabled={!ready}
            data-arm="add"
            aria-disabled={!armed}
            onClick={guard('add', add)}
          >
            {ready ? (
              <PlusIcon aria-hidden="true" />
            ) : (
              <CircleNotchIcon className="animate-spin" aria-hidden="true" />
            )}
            {ready ? say('add', session.step_up_fresh ? 'Add' : 'Sign in and add') : 'Adding…'}
          </Button>
        </Frame>
      );
    }
    case 'added':
      return (
        <Frame>
          <MachineMark done />
          <h1 className="text-xl font-semibold tracking-tight break-words">
            Added <bdi className="font-mono">{state.hostname}</bdi>
          </h1>
          <NewLocked machineId={state.machineId} />
          <Button size="lg" className="w-full" onClick={() => navigate(machinePath(state.machineId))}>
            Open machine
          </Button>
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
