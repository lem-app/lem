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
 * another, without saying which address it is for, but saying which
 * account the user is signed in as, with a way to sign in with another
 * (the link's token waits in this tab across it).
 */

import {
  CheckCircleIcon,
  CircleNotchIcon,
  EnvelopeOpenIcon,
  FlagIcon,
  HourglassIcon,
  SignInIcon,
  UserSwitchIcon,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import type { InvitationRef, ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { Eyebrow } from '@/components/brand';
import { useDialogs, type DialogProps } from '@/components/dialogs/controller';
import { useLive } from '@/components/dialogs/use-live';
import { Button } from '@/components/ui/button';
import { Alert, Card, CardContent, Skeleton } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { navigate } from '@/lib/router';
import { useSharingStore } from '@/lib/share-store';
import {
  dateText,
  durationText,
  failText,
  forgetInvitation,
  invitationToken,
  INVITATION_PATH,
  inviteeRoleLine,
  isAppShare,
  machineName,
  ownerName,
  problemCode,
  ROLE_LABEL,
  tabStorage,
  resourceName,
} from '@/lib/sharing';
import { Identity, Text, useStepFocus } from './bits';

/** The refusals an invitation can meet: used or expired (whatever the
 * cause), for another address, or another failure in words. */
export type Refusal = { kind: 'gone' } | { kind: 'mismatch' } | { kind: 'text'; text: string };

export const GONE_TEXT =
  "This invitation was already used or has expired. If you accepted it, it's under Shared with me. Otherwise, ask the person who sent it for a new one.";

export function refusalOf(e: unknown): Refusal {
  switch (problemCode(e)) {
    case 'not_found':
      return { kind: 'gone' };
    case 'invitation_mismatch':
      return { kind: 'mismatch' };
    case 'rate_limited':
      return { kind: 'text', text: 'Too many attempts. Wait a few minutes, then open the link again.' };
    default:
      return { kind: 'text', text: failText(e) };
  }
}

/** A refusal in one line (where there is no room for its buttons). */
export function invitationRefusal(e: unknown): string {
  const r = refusalOf(e);
  if (r.kind === 'gone') return GONE_TEXT;
  if (r.kind === 'mismatch')
    return 'This invitation is for a different email address. Sign in with the account for the address it was sent to.';
  return r.text;
}

type Outcome = 'accepted' | 'declined';

/** The invitation's details and its answers. */
export function InvitationView({
  share,
  invitation,
  onAnswered,
  footer = false,
}: {
  share: ShareItem;
  invitation: InvitationRef;
  onAnswered: (o: Outcome, s: ShareItem) => void;
  /** In a dialog: the answers are its footer. */
  footer?: boolean;
}) {
  const { api, session } = useLem();
  const dialogs = useDialogs();
  const store = useSharingStore();
  const live = useLive();
  const [busy, setBusy] = useState<Outcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const owner = ownerName(share);
  const machine = machineName(share);
  const app = isAppShare(share);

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
          {app ? 'App' : 'Terminal'} <Text value={resourceName(share)} className="font-medium" /> on {owner}
          &apos;s machine <Text value={machineName(share)} className="font-medium" />
        </dd>
        <dt className="text-muted-foreground">Access</dt>
        <dd className="min-w-0">
          <span className="font-medium">{ROLE_LABEL[share.role]}</span>
          <span className="block text-muted-foreground">{inviteeRoleLine(share.role, owner, machine)}</span>
          <span className="block">
            {share.addressed === true ? (
              `${durationText(share.lifetime)}, starting when you accept`
            ) : (
              <>
                {durationText(share.lifetime)}, starting when <Text value={owner} /> gives access
              </>
            )}
          </span>
        </dd>
        <dt className="text-muted-foreground">Accept by</dt>
        <dd>{dateText(share.invite_expires_at)}</dd>
      </dl>
      <Alert>
        {share.addressed === true ? (
          <p>
            This invitation is for{' '}
            {session.user.email !== undefined && session.user.email !== '' ? (
              <Text value={session.user.email} className="font-medium" />
            ) : (
              'your verified email'
            )}
            . If you accept, {app ? '' : 'you get access straight away, and '}
            <Text value={owner} /> sees your name and verified email. Once you&apos;re in,{' '}
            <Text value={owner} /> and anyone else {app ? 'using this app' : 'on this terminal'} see your name
            and when you&apos;re connected.
            {app && (
              // The grant needs the app running (ADR-0013 §5.2): one that is
              // not is given by the owner once it is, never by itself.
              <span className="mt-1 block" data-testid="invite-app-access">
                You get access straight away if the app is running. Otherwise <Text value={owner} /> gives it
                to you once it is.
              </span>
            )}
          </p>
        ) : (
          <p>
            If you accept, <Text value={owner} /> sees your name and verified email, and checks it&apos;s you
            before you get access. Once you&apos;re in, <Text value={owner} /> and anyone else{' '}
            {app ? 'using this app' : 'on this terminal'} see your name and when you&apos;re connected.
          </p>
        )}
        <p className="mt-1">
          If you decline, <Text value={owner} /> sees that you declined, and your name.
        </p>
        <p className="mt-1 text-muted-foreground">
          A direct connection shows your network address to their machine.
        </p>
      </Alert>
      {error !== null && <Alert variant="destructive">{error}</Alert>}
      {footer ? null : <Answers busy={busy} answer={answer} report={report} />}
    </div>
  );

  function report() {
    dialogs.open({
      kind: 'report',
      share,
      side: 'grantee',
      ...('token' in invitation ? { token: invitation.token } : {}),
      onEnded: () => onAnswered('declined', share),
    });
  }
}

/** Accept, Decline, and Report and decline. */
function Answers({
  busy,
  answer,
  report,
  className,
}: {
  busy: Outcome | null;
  answer: (o: Outcome) => Promise<void>;
  report: () => void;
  className?: string;
}) {
  return (
    <div className={className ?? 'flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap sm:items-center'}>
      <Button
        variant="ghost"
        size="sm"
        className="max-md:h-11 sm:mr-auto"
        disabled={busy !== null}
        onClick={report}
      >
        <FlagIcon aria-hidden="true" />
        Report and decline
      </Button>
      <Button
        variant="outline"
        disabled={busy !== null}
        className="max-md:h-11"
        onClick={() => void answer('declined')}
      >
        {busy === 'declined' && (
          <CircleNotchIcon className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
        )}
        Decline
      </Button>
      <Button
        disabled={busy !== null}
        className="max-md:h-11"
        onClick={() => void answer('accepted')}
        data-autofocus
      >
        {busy === 'accepted' && (
          <CircleNotchIcon className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
        )}
        Accept
      </Button>
    </div>
  );
}

/** What happens after Accept: access now (an invitation to the user's
 * email), or the owner's confirm, of which Lem does not tell the owner. */
function AcceptedNext({ share }: { share: ShareItem }) {
  const owner = ownerName(share);
  if (share.state === 'active')
    return (
      <p className="text-sm text-muted-foreground" data-testid="accepted-access">
        <Text value={resourceName(share)} /> opens from Shared with me
        {share.not_after !== undefined ? `, until ${dateText(share.not_after)}` : ''}.
      </p>
    );
  return (
    <p className="text-sm text-muted-foreground">
      Lem doesn&apos;t email <Text value={owner} />. Let them know you&apos;ve accepted. Once they give
      access, <Text value={resourceName(share)} /> opens from Shared with me.
    </p>
  );
}

/** After an answer: what happens next (the page's heading says which). */
function Answered({ outcome, share }: { outcome: Outcome; share: ShareItem }) {
  if (outcome === 'declined')
    return (
      <div className="flex flex-col items-start gap-3" role="status">
        <p>Nothing was shared.</p>
        <Button variant="outline" className="max-md:h-11" onClick={() => navigate('/')}>
          Go to Home
        </Button>
      </div>
    );
  return (
    <div className="flex flex-col items-start gap-3" role="status">
      <span className="grid size-10 place-items-center rounded-full bg-highlight/30" aria-hidden="true">
        {share.state === 'active' ? (
          <CheckCircleIcon className="size-5" />
        ) : (
          <HourglassIcon className="size-5" />
        )}
      </span>
      <AcceptedNext share={share} />
      <Button className="max-md:h-11" onClick={() => navigate('/shared')}>
        Go to Shared with me
      </Button>
    </div>
  );
}

/** The heading after an answer. */
function answeredTitle(outcome: Outcome, owner: string, share: ShareItem): string {
  if (outcome === 'declined') return 'Invitation declined';
  return share.state === 'active'
    ? 'You accepted. You have access now.'
    : `You accepted. ${owner} needs to confirm it's you.`;
}

/** Signed in as another account than the invitation's: who, and a way to
 * sign in with the right one (the token waits in this tab). */
function WrongAccount() {
  const { session, cfg, signOutTo } = useLem();
  const provider = cfg.providers.length === 1 ? cfg.providers[0]?.name : undefined;
  const as = session.user.email ?? session.user.name;
  return (
    <div className="flex flex-col items-start gap-3">
      <span className="grid size-10 place-items-center rounded-full bg-muted" aria-hidden="true">
        <UserSwitchIcon className="size-5" />
      </span>
      <p role="alert" className="font-medium">
        You&apos;re signed in as <Text value={as} wrap />
        {provider !== undefined && <> ({provider})</>}. This invitation is for a different email address.
      </p>
      <p className="text-sm text-muted-foreground">
        Sign in with the account for the address it was sent to. Your sign-in provider must confirm that
        address.
      </p>
      <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
        <Button className="max-md:h-11" onClick={() => signOutTo(INVITATION_PATH)}>
          <SignInIcon aria-hidden="true" />
          Sign in with another account
        </Button>
        <Button variant="outline" className="max-md:h-11" onClick={() => navigate('/')}>
          Go to Home
        </Button>
      </div>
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
    | { name: 'refused'; refusal: Refusal }
    | { name: 'answered'; outcome: Outcome; share: ShareItem }
  >(token === null ? { name: 'refused', refusal: { kind: 'text', text: '' } } : { name: 'loading' });

  useEffect(() => {
    if (token === null) return;
    let live = true;
    api.lookupInvitation({ token }).then(
      (share) => live && setState({ name: 'ok', share }),
      (e: unknown) => live && setState({ name: 'refused', refusal: refusalOf(e) }),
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
          {state.name === 'answered' && owner !== null ? (
            answeredTitle(state.outcome, owner, state.share)
          ) : owner !== null && state.name === 'ok' ? (
            <>
              <Text value={owner} wrap /> wants to share {isAppShare(state.share) ? 'an app' : 'a terminal'}{' '}
              with you
            </>
          ) : (
            'An invitation'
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
          {state.name === 'refused' && state.refusal.kind === 'mismatch' && <WrongAccount />}
          {state.name === 'refused' && state.refusal.kind !== 'mismatch' && (
            <div className="flex flex-col items-start gap-3">
              <span className="grid size-10 place-items-center rounded-full bg-muted" aria-hidden="true">
                <EnvelopeOpenIcon className="size-5" />
              </span>
              <p role="alert" className="font-medium">
                {token === null
                  ? 'Open the invitation link again.'
                  : state.refusal.kind === 'gone'
                    ? GONE_TEXT
                    : state.refusal.text}
              </p>
              {token === null && (
                <p className="text-sm text-muted-foreground">
                  The link from the person who shared it with you brings you here with the invitation.
                </p>
              )}
              <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
                {state.refusal.kind === 'gone' && (
                  <Button className="max-md:h-11" onClick={() => navigate('/shared')}>
                    Go to Shared with me
                  </Button>
                )}
                <Button variant="outline" className="max-md:h-11" onClick={() => navigate('/')}>
                  Go to Home
                </Button>
              </div>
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
  const heading = useStepFocus<HTMLHeadingElement>(done === null ? 'ask' : done.outcome);
  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogHeader>
        <DialogTitle ref={heading} tabIndex={-1} className="[overflow-wrap:anywhere] focus:outline-none">
          {done === null ? (
            <>
              <Text value={owner} wrap /> wants to share {isAppShare(request.share) ? 'an app' : 'a terminal'}{' '}
              with you
            </>
          ) : (
            answeredTitle(done.outcome, owner, done.share)
          )}
        </DialogTitle>
        <DialogDescription>Invitation</DialogDescription>
      </DialogHeader>
      {done === null ? (
        <InvitationDialogBody
          share={request.share}
          onAnswered={(outcome, share) => setDone({ outcome, share })}
        />
      ) : (
        <>
          <DialogBody>
            {done.outcome === 'accepted' ? (
              <div className="flex items-start gap-2" role="status">
                <CheckCircleIcon className="mt-0.5 size-4 shrink-0 text-green-700" aria-hidden="true" />
                <AcceptedNext share={done.share} />
              </div>
            ) : (
              <p className="text-sm" role="status">
                Nothing was shared.
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <Button onClick={close}>Done</Button>
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}

/** The invitation in the dialog: its answers are the footer. */
function InvitationDialogBody({
  share,
  onAnswered,
}: {
  share: ShareItem;
  onAnswered: (o: Outcome, s: ShareItem) => void;
}) {
  const { api } = useLem();
  const dialogs = useDialogs();
  const store = useSharingStore();
  const live = useLive();
  const [busy, setBusy] = useState<Outcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const invitation: InvitationRef = { share_id: share.id };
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
    <>
      <DialogBody>
        <InvitationView share={share} invitation={invitation} onAnswered={onAnswered} footer />
        {error !== null && <Alert variant="destructive">{error}</Alert>}
      </DialogBody>
      <DialogFooter className="sm:justify-between">
        <Answers
          busy={busy}
          answer={answer}
          report={() =>
            dialogs.open({
              kind: 'report',
              share,
              side: 'grantee',
              onEnded: () => onAnswered('declined', share),
            })
          }
          className="flex w-full flex-col-reverse gap-2 sm:flex-row sm:items-center"
        />
      </DialogFooter>
    </>
  );
}
