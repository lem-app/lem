// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine's own link, opened here: its secret was moved out of the address before the page sent
// anything (main.tsx). The machine is named from its own sealed message, and added only when the
// person says so; nothing is done on load.

import { CheckIcon, CircleNotchIcon, HardDrivesIcon, PlusIcon } from '@phosphor-icons/react';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from 'react';
import { stepUpUrl } from '@/api/client';
import { useLem } from '@/app-context';
import {
  NewLocked,
  SILENT_TEXT,
  UnsureButtons,
  UNSURE_TEXT,
  useEnrolFlow,
  useSameName,
} from '@/components/dialogs/AddMachineDialog';
import { UNTOLD } from '@/components/lock/standing';
import { UnlockCard } from '@/components/lock/UnlockCard';
import { Dot } from '@/components/brand';
import { Button } from '@/components/ui/button';
import { Alert, Card, FieldError, Input, Label } from '@/components/ui/card';
import { aliasOf, ENROL_TEXT, type EnrolFlow, type EnrolState } from '@/machine/link';
import { ADD_PATH, addLink, forgetAddLink } from '@/lib/add-link';
import { useArming } from '@/lib/arming';
import { useInventory } from '@/lib/inventory';
import {
  freeName,
  LABEL_MAX_BYTES,
  machineNameTaken,
  machineNames,
  nameNotPlain,
  nameTooLong,
} from '@/lib/names';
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
const DONE: ReadonlySet<EnrolState['s']> = new Set([
  'added',
  'silent',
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
  const reload = useRef(inv.reload);
  reload.current = inv.reload;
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
  const machine = useRef<{ hostname: string; fingerprint: string } | null>(null);
  if (state.s === 'confirm' || state.s === 'adding') machine.current = state;
  const hostname = machine.current?.hostname ?? null;
  const sameName = useSameName(hostname);
  const taken = inv.machines.state === 'ok' ? machineNames(inv.machines.value) : [];
  const [typed, setTyped] = useState(came?.name ?? null);
  const name = typed ?? (hostname === null ? '' : freeName(aliasOf(hostname), taken));

  const wrong = nameTooLong(name) ?? nameNotPlain(name) ?? machineNameTaken(name, taken);

  const leave = () => {
    setGoing('leaving');
    if (!pressAdd(tabStorage(), session, rid, name.trim())) leavePage.to(stepUpUrl(ADD_PATH));
  };
  // The link is read again: the flow may be over.
  const backToCard = (why: string) => {
    forget(tabStorage(), 'trip');
    setGoing(null);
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
    else if (wrong === null) void flow?.add(name.trim());
  });
  // Safari's Back shows the page as it was left.
  const onShown = useEffectEvent((e: PageTransitionEvent) => {
    if (e.persisted && going === 'leaving') backToCard(ADD_TEXT.gaveUp);
  });

  useEffect(() => {
    if (DONE.has(s)) forgetAddLink(tabStorage());
    follow(s);
  }, [s]);
  useEffect(() => {
    if (going === 'pressed' && s === 'confirm' && listed !== 'loading') goOn();
  }, [going, s, listed]);
  const up = state.s === 'added' ? state.up : null;
  useEffect(() => {
    if (up !== null) void reload.current();
  }, [up]);
  useEffect(() => {
    const shown = (e: PageTransitionEvent) => onShown(e);
    window.addEventListener('pageshow', shown);
    return () => window.removeEventListener('pageshow', shown);
  }, []);

  const add = () => {
    setNotice(null);
    setTyped(name);
    if (listed === 'error') void inv.reload();
    if (session.step_up_fresh) setGoing('pressed');
    else leave();
  };

  const ready = s === 'confirm' && going === null;
  const card = (
    <Frame>
      <MachineMark />
      <h1 className="text-xl font-semibold tracking-tight">Add this machine?</h1>
      <AddForm
        name={name}
        onName={setTyped}
        wrong={ready ? wrong : null}
        ready={ready}
        action={session.step_up_fresh ? 'Add' : 'Sign in and add'}
        onAdd={add}
      >
        {sameName && (
          <p className="font-mono text-sm text-muted-foreground" data-testid="add-fingerprint">
            {machine.current?.fingerprint}
          </p>
        )}
        <div className="flex flex-col gap-1.5 text-sm">
          <span className="text-[13px] font-medium leading-none text-secondary-foreground">Account</span>
          <bdi className="break-words">{account}</bdi>
        </div>
        {notice !== null && <Alert>{notice}</Alert>}
      </AddForm>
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
          <h1 className="text-xl font-semibold tracking-tight">{UNTOLD}</h1>
          <p className="-mt-2 text-sm text-muted-foreground">{UNSURE_TEXT}</p>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <UnsureButtons flow={flow} />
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
            <NewUp up={state.up} />
            <NewLocked machineId={state.machineId} />
          </div>
          <Button
            size="lg"
            className="w-full sm:w-auto sm:self-end"
            onClick={() => navigate(machinePath(state.machineId))}
          >
            Open machine
          </Button>
        </Frame>
      );
    case 'silent':
      return (
        <Frame>
          <Alert role="status">
            <bdi>{state.name}</bdi> {SILENT_TEXT}
          </Alert>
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

function AddForm({
  name,
  onName,
  wrong,
  ready,
  action,
  onAdd,
  children,
}: {
  name: string;
  onName: (name: string) => void;
  wrong: string | null;
  ready: boolean;
  action: string;
  onAdd: () => void;
  children: ReactNode;
}) {
  const id = useId();
  const canAdd = ready && wrong === null && name.trim() !== '';
  const { armed, guard, say } = useArming(String(ready), false, 'add');
  return (
    <form className="flex flex-col gap-5" onSubmit={(e) => e.preventDefault()}>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-name`}>Name</Label>
        <Input
          id={`${id}-name`}
          value={name}
          maxLength={LABEL_MAX_BYTES}
          disabled={!ready}
          data-arm="add"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={wrong !== null}
          aria-describedby={wrong === null ? undefined : `${id}-wrong`}
          onChange={(e) => onName(e.target.value)}
        />
        {wrong !== null && <FieldError id={`${id}-wrong`}>{wrong}</FieldError>}
      </div>
      {children}
      <Button
        type="submit"
        size="lg"
        className="w-full sm:w-auto sm:self-end"
        disabled={!canAdd}
        data-arm="add"
        aria-disabled={!armed}
        onClick={guard('add', onAdd)}
      >
        {ready ? (
          say(
            'add',
            <span className="flex items-center justify-center gap-2">
              <PlusIcon aria-hidden="true" />
              {action}
            </span>,
          )
        ) : (
          <>
            <CircleNotchIcon className="animate-spin" aria-hidden="true" />
            Adding…
          </>
        )}
      </Button>
    </form>
  );
}

const UP_TEXT = { connecting: 'Connecting…', online: 'Online', offline: 'Offline' } as const;

function NewUp({ up }: { up: keyof typeof UP_TEXT }) {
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
