// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

/**
 * An invitation, as the person invited sees it (docs/design/sharing.md
 * §3.4): who shares what with which role, until when, and what accepting
 * shows the owner; Accept or Decline; Report. Two ways in: the link
 * (/i#<token>: InvitationPage, the token taken from the address before
 * anything else, main.tsx) and an invitation addressed to the user's
 * verified email (Shared with me: InvitationDialog, by the share's ID).
 *
 * Every refusal reads as the control plane makes it: an unknown, used or
 * expired invitation is one message, whatever the cause; a mismatch is
 * another, without saying which address it is for.
 */

import {
  CheckCircleIcon,
  CircleNotchIcon,
  EnvelopeOpenIcon,
  FlagIcon,
  HourglassIcon,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import type { InvitationRef, ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { Eyebrow } from '@/components/brand';
import { useDialogs, type DialogProps } from '@/components/dialogs/controller';
import { useLive } from '@/components/dialogs/use-live';
import { Button } from '@/components/ui/button';
import { Alert, Card, CardContent, Skeleton } from '@/components/ui/card';
import { Dialog, DialogBody, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { navigate } from '@/lib/router';
import { useSharingStore } from '@/lib/share-store';
import {
  dateText,
  durationText,
  failText,
  forgetInvitation,
  invitationToken,
  inviteeRoleLine,
  machineName,
  ownerName,
  problemCode,
  ROLE_LABEL,
  tabStorage,
  terminalName,
} from '@/lib/sharing';
import { Identity, Text } from './bits';

/** The refusals an invitation can meet, in the words shown. */
export function invitationRefusal(e: unknown): string {
  switch (problemCode(e)) {
    case 'not_found':
      return 'This invitation has already been used or has expired. Ask the person who sent it for a new one.';
    case 'invitation_mismatch':
      return 'This invitation is not for this account. Sign in with the account it was sent to, or ask for a new invitation.';
    case 'rate_limited':
      return 'Too many attempts. Wait a few minutes, then open the link again.';
    default:
      return failText(e);
  }
}

type Outcome = 'accepted' | 'declined';

/** The invitation's details and its answers. */
export function InvitationView({
  share,
  invitation,
  onAnswered,
}: {
  share: ShareItem;
  invitation: InvitationRef;
  onAnswered: (o: Outcome, s: ShareItem) => void;
}) {
  const { api } = useLem();
  const dialogs = useDialogs();
  const store = useSharingStore();
  const live = useLive();
  const [busy, setBusy] = useState<Outcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const owner = ownerName(share);

  const answer = async (o: Outcome) => {
    setBusy(o);
    setError(null);
    try {
      const after = o === 'accepted' ? await api.acceptInvitation(invitation) : share;
      if (o === 'declined') await api.declineInvitation(invitation);
      void store?.refresh('shared');
      if (live.current) onAnswered(o, after);
    } catch (e) {
      if (live.current) setError(invitationRefusal(e));
    } finally {
      if (live.current) setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-3 text-sm">
        <dt className="text-muted-foreground">From</dt>
        <dd className="min-w-0">
          <Identity name={share.owner_name} email={share.owner_email} provider={share.owner_provider} />
        </dd>
        <dt className="text-muted-foreground">What</dt>
        <dd className="min-w-0">
          Terminal <Text value={terminalName(share)} className="font-medium" /> on {owner}&apos;s machine{' '}
          <Text value={machineName(share)} className="font-medium" />
        </dd>
        <dt className="text-muted-foreground">Access</dt>
        <dd className="min-w-0">
          <span className="font-medium">{ROLE_LABEL[share.role]}</span>
          <span className="block text-muted-foreground">{inviteeRoleLine(share.role)}</span>
        </dd>
        <dt className="text-muted-foreground">For</dt>
        <dd>
          {durationText(share.lifetime)} once <Text value={owner} /> gives access
        </dd>
        <dt className="text-muted-foreground">Answer by</dt>
        <dd>{dateText(share.invite_expires_at)}</dd>
      </dl>
      <Alert>
        <p>
          Whether you accept or decline, <Text value={owner} /> sees your name. If you accept, they also see
          your verified email and when you are connected, and confirm it is you before anything is shared.
        </p>
        <p className="mt-1 text-muted-foreground">
          A direct connection shows your network address to their machine.
        </p>
      </Alert>
      {error !== null && <Alert variant="destructive">{error}</Alert>}
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={busy !== null} onClick={() => void answer('accepted')} data-autofocus>
          {busy === 'accepted' && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
          Accept
        </Button>
        <Button variant="outline" disabled={busy !== null} onClick={() => void answer('declined')}>
          {busy === 'declined' && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
          Decline
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto"
          onClick={() => dialogs.open({ kind: 'report', share, side: 'grantee' })}
        >
          <FlagIcon aria-hidden="true" />
          Report this invitation
        </Button>
      </div>
    </div>
  );
}

/** After an answer: what happens next. */
function Answered({ outcome, share }: { outcome: Outcome; share: ShareItem }) {
  const owner = ownerName(share);
  if (outcome === 'declined')
    return (
      <div className="flex flex-col items-start gap-3">
        <p className="font-medium">Declined. Nothing was shared.</p>
        <Button variant="outline" onClick={() => navigate('/')}>
          Go to Lem
        </Button>
      </div>
    );
  return (
    <div className="flex flex-col items-start gap-3" role="status">
      <span className="grid size-10 place-items-center rounded-full bg-highlight/30" aria-hidden="true">
        <HourglassIcon className="size-5" />
      </span>
      <p className="font-medium">
        Waiting for <Text value={owner} /> to confirm it&apos;s you.
      </p>
      <p className="text-sm text-muted-foreground">
        <Text value={terminalName(share)} /> appears under Shared with me, and opens from there once{' '}
        <Text value={owner} /> gives access.
      </p>
      <Button onClick={() => navigate('/shared')}>Go to Shared with me</Button>
    </div>
  );
}

/** /i: the link's page. Signed out, the visitor signed in first and came
 * back here; the token waited in this tab's storage. */
export function InvitationPage() {
  const { api } = useLem();
  const [token] = useState(() => invitationToken(tabStorage()));
  const [state, setState] = useState<
    | { name: 'loading' }
    | { name: 'ok'; share: ShareItem }
    | { name: 'refused'; text: string }
    | { name: 'answered'; outcome: Outcome; share: ShareItem }
  >(token === null ? { name: 'refused', text: '' } : { name: 'loading' });

  useEffect(() => {
    if (token === null) return;
    let live = true;
    api.lookupInvitation({ token }).then(
      (share) => live && setState({ name: 'ok', share }),
      (e: unknown) => live && setState({ name: 'refused', text: invitationRefusal(e) }),
    );
    return () => {
      live = false;
    };
  }, [api, token]);

  const owner = state.name === 'ok' || state.name === 'answered' ? ownerName(state.share) : null;
  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-5">
      <div className="flex flex-col gap-1">
        <Eyebrow>Invitation</Eyebrow>
        <h1 className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">
          {owner !== null ? (
            <>
              <Text value={owner} wrap /> wants to share a terminal with you
            </>
          ) : (
            'A shared terminal'
          )}
        </h1>
      </div>
      <Card>
        <CardContent className="flex flex-col gap-4 p-5 md:p-7">
          {state.name === 'loading' && (
            <div className="flex flex-col gap-2.5" role="status" aria-label="Loading the invitation">
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-5 w-1/2" />
              <Skeleton className="h-5 w-3/5" />
            </div>
          )}
          {state.name === 'refused' && (
            <div className="flex flex-col items-start gap-3">
              <span className="grid size-10 place-items-center rounded-full bg-muted" aria-hidden="true">
                <EnvelopeOpenIcon className="size-5" />
              </span>
              <p role="alert" className="font-medium">
                {token === null ? 'Open the invitation link again.' : state.text}
              </p>
              {token === null && (
                <p className="text-sm text-muted-foreground">
                  The link from the person who shared the terminal brings you here with the invitation.
                </p>
              )}
              <Button variant="outline" onClick={() => navigate('/')}>
                Go to Lem
              </Button>
            </div>
          )}
          {state.name === 'ok' && token !== null && (
            <InvitationView
              share={state.share}
              invitation={{ token }}
              onAnswered={(outcome, share) => {
                // The link is spent (accepted) or no longer wanted.
                forgetInvitation(tabStorage());
                setState({ name: 'answered', outcome, share });
              }}
            />
          )}
          {state.name === 'answered' && <Answered outcome={state.outcome} share={state.share} />}
        </CardContent>
      </Card>
    </div>
  );
}

/** An invitation addressed to the user, from Shared with me. */
export function InvitationDialog({ request, close }: DialogProps<'invitation'>) {
  const [done, setDone] = useState<{ outcome: Outcome; share: ShareItem } | null>(null);
  const owner = ownerName(request.share);
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle className="[overflow-wrap:anywhere]">
          <Text value={owner} wrap /> wants to share a terminal with you
        </DialogTitle>
        <DialogDescription>Invitation</DialogDescription>
      </DialogHeader>
      <DialogBody className="pb-5">
        {done === null ? (
          <InvitationView
            share={request.share}
            invitation={{ share_id: request.share.id }}
            onAnswered={(outcome, share) => setDone({ outcome, share })}
          />
        ) : done.outcome === 'accepted' ? (
          <p className="flex items-start gap-2 text-sm" role="status">
            <CheckCircleIcon className="mt-0.5 size-4 shrink-0 text-green-700" aria-hidden="true" />
            <span>
              Accepted. Waiting for <Text value={owner} /> to confirm it&apos;s you.
            </span>
          </p>
        ) : (
          <p className="text-sm" role="status">
            Declined. Nothing was shared.
          </p>
        )}
      </DialogBody>
    </Dialog>
  );
}
