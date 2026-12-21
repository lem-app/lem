// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine's own link, opened here: its secret was moved out of the address before the page sent
// anything (main.tsx). The machine is named from its own sealed message, and added only when the
// person says so; nothing is done on load.

import {
  CheckIcon,
  CircleNotchIcon,
  HardDrivesIcon,
  PlusIcon,
  ShieldWarningIcon,
} from '@phosphor-icons/react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { stepUpUrl } from '@/api/client';
import { useLem } from '@/app-context';
import { useEnrolFlow, useSameName } from '@/components/dialogs/AddMachineDialog';
import { Button } from '@/components/ui/button';
import { Alert, Card } from '@/components/ui/card';
import { ENROL_TEXT, LINK_TEXT, type EnrolFlow, type EnrolState } from '@/device/link';
import { ADD_PATH, addLink, forgetAddLink } from '@/lib/add-link';
import { useInventory } from '@/lib/inventory';
import { machinePath, navigate } from '@/lib/router';
import { tabStorage } from '@/lib/sharing';

export const ADD_TEXT = {
  none: 'Open the link from your terminal again.',
  expired: 'This link expired or was used. Run lem enroll on the machine for a new one.',
  bad: `${ENROL_TEXT.bad} Run lem enroll on the machine for a new link.`,
} as const;

// Where the link is done with, added or not: it opens nothing more, so the tab keeps no secret.
const DONE: ReadonlySet<EnrolState['s']> = new Set([
  'added',
  'claimed',
  'expired',
  'bad',
  'refused',
  'failed',
  'unlinked',
]);

export function AddPage() {
  const { workspace, session } = useLem();
  const device = workspace.device ?? null;
  const [link] = useState(() => addLink(tabStorage()));
  const account = session.user.email ?? session.user.name;
  if (link === null)
    return (
      <Frame>
        <Alert role="status">{ADD_TEXT.none}</Alert>
      </Frame>
    );
  if (device === null)
    return (
      <Frame>
        <Alert variant="destructive">This page can&apos;t add machines.</Alert>
      </Frame>
    );
  return <AddLink link={link} account={account} fresh={session.step_up_fresh} />;
}

function AddLink({
  link,
  account,
  fresh,
}: {
  link: { rid: Uint8Array; secret: Uint8Array };
  account: string;
  fresh: boolean;
}) {
  const { workspace } = useLem();
  const inv = useInventory();
  const { flow, state } = useEnrolFlow(workspace.device ?? null, 0, (f: EnrolFlow) =>
    f.open(link.rid, link.secret),
  );
  const reload = useRef(inv.reload);
  reload.current = inv.reload;
  const s = state.s;
  const asked = state.s === 'confirm' || state.s === 'adding';
  const sameName = useSameName(workspace.device ?? null, asked ? state.hostname : null);
  useEffect(() => {
    if (DONE.has(s)) forgetAddLink(tabStorage());
    if (s === 'added') void reload.current();
    // The sign-in is too old to add a machine: renewed, and the person adds it on coming back.
    if (s === 'reauth') location.assign(stepUpUrl(ADD_PATH));
  }, [s]);

  const add = () => {
    if (!fresh) {
      location.assign(stepUpUrl(ADD_PATH));
      return;
    }
    void flow?.add();
  };

  switch (state.s) {
    case 'opening':
      return (
        <Frame>
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
            Reading the link…
          </p>
        </Frame>
      );
    case 'reauth':
      return (
        <Frame>
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <CircleNotchIcon className="size-4 animate-spin" aria-hidden="true" />
            Confirming it&apos;s you…
          </p>
        </Frame>
      );
    case 'confirm':
    case 'adding':
      return (
        <Frame>
          <MachineMark />
          <h1 className="text-xl font-semibold tracking-tight text-balance break-words">
            Add <bdi className="font-mono">{state.hostname}</bdi> to <bdi>{account}</bdi>?
          </h1>
          {sameName && (
            <p className="-mt-2 font-mono text-sm text-muted-foreground" data-testid="add-fingerprint">
              {state.fingerprint}
            </p>
          )}
          <Button size="lg" className="w-full" disabled={state.s !== 'confirm'} onClick={add}>
            {state.s === 'confirm' ? (
              <PlusIcon aria-hidden="true" />
            ) : (
              <CircleNotchIcon className="animate-spin" aria-hidden="true" />
            )}
            {state.s === 'confirm' ? 'Add' : 'Adding…'}
          </Button>
        </Frame>
      );
    case 'added':
      return (
        <Frame>
          <MachineMark done />
          <h1 className="text-xl font-semibold tracking-tight break-words">
            Added <bdi className="font-mono">{state.hostname}</bdi>
          </h1>
          <Button size="lg" className="w-full" onClick={() => navigate(machinePath(state.machineId))}>
            Open machine
          </Button>
        </Frame>
      );
    case 'unlinked':
      return (
        <Frame>
          <Alert variant="warning" icon={ShieldWarningIcon} role="status">
            <p className="font-medium">{ENROL_TEXT.unlinked}</p>
            <p>Open the link in a browser you use with Lem.</p>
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
    case 'refused':
      return (
        <Frame>
          <Alert variant="destructive">
            <p>{LINK_TEXT.taken}</p>
            <p>
              <bdi>{state.hostname}</bdi>: <span className="font-mono">{state.fingerprint}</span>
            </p>
          </Alert>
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
