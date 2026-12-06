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
 * Report a share or an invitation to the people who run this Lem service
 * (ADR-0010 §9; sharing-api.md §7): why, and optionally what happened. The
 * report names the other party. When the intake turns it away
 * (rate_limited), the deployment's abuse contact, if it gave one, is shown
 * as a mailto: link built from the encoded address.
 *
 * A report does not stop anything by itself, so the dialog offers, checked,
 * to also end the share (stop sharing, leave, withdraw or decline). The
 * report is sent first, then the share is ended; a report that fails does
 * not keep the share going when the box is checked, and the dialog says
 * how each went.
 */

import { CircleNotchIcon, FlagIcon } from '@phosphor-icons/react';
import { useId, useState, type FormEvent } from 'react';
import { ProblemError } from '@/api/client';
import type { ReportReason, ShareItem } from '@/api/types';
import type { Api } from '@/api/client';
import { useLem } from '@/app-context';
import type { DialogProps } from '@/components/dialogs/controller';
import { useLive } from '@/components/dialogs/use-live';
import { Button } from '@/components/ui/button';
import { Alert, Label, Select } from '@/components/ui/card';
import { useSharingStore } from '@/lib/share-store';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  failText,
  granteeName,
  mailtoHref,
  ownerName,
  plain,
  REPORT_REASONS,
  terminalName,
} from '@/lib/sharing';
import { Text, useStepFocus } from './bits';

const MAX_TEXT = 4000;

/** Why a report did not go: too many (rate_limited), not taken for a link
 * invitation (not_found: the invitee is not a party until the API takes
 * the link as proof), or another failure. */
type Refused =
  | { busy: true; contact: string | null }
  | { unfiled: true; contact: string | null }
  | { text: string };

/** An invitation by link the user has not accepted: the API does not take
 * a report for it yet (the user is no party to it). */
function linkInvitation(share: ShareItem, side: 'owner' | 'grantee'): boolean {
  return side === 'grantee' && share.state === 'invited' && share.email === undefined;
}

/** What the report can also do to the share, and what that is called. */
export interface Also {
  label: string;
  done: string;
  run: (api: Pick<Api, 'revokeShare' | 'leaveShare' | 'declineInvitation'>) => Promise<void>;
  list: 'owned' | 'shared';
}

export function alsoOf(share: ShareItem, side: 'owner' | 'grantee', token?: string): Also | null {
  const who = granteeName(share);
  if (side === 'owner') {
    if (share.state === 'active')
      return {
        label: `Also stop sharing with ${who}`,
        done: `You stopped sharing with ${who}.`,
        run: (api) => api.revokeShare(share.id),
        list: 'owned',
      };
    if (share.state === 'accepted')
      return {
        label: `Also decline ${who}`,
        done: `You declined ${who}. Nothing was shared.`,
        run: (api) => api.revokeShare(share.id),
        list: 'owned',
      };
    return null;
  }
  switch (share.state) {
    case 'active':
      return {
        label: 'Also leave this share',
        done: 'You left the share.',
        run: (api) => api.leaveShare(share.id),
        list: 'shared',
      };
    case 'accepted':
      return {
        label: 'Also withdraw',
        done: 'You withdrew. Nothing was shared.',
        run: (api) => api.leaveShare(share.id),
        list: 'shared',
      };
    case 'invited':
      return {
        label: 'Also decline this invitation',
        done: 'You declined the invitation.',
        run: (api) => api.declineInvitation(token !== undefined ? { token } : { share_id: share.id }),
        list: 'shared',
      };
    default:
      return null;
  }
}

/** How the share's ending went: done, or why not. */
type Ended = { ok: true } | { ok: false; text: string };

export function ReportDialog({ request, close }: DialogProps<'report'>) {
  const { api } = useLem();
  const live = useLive();
  const ids = useId();
  const store = useSharingStore();
  const { share, side } = request;
  const also = alsoOf(share, side, request.token);
  const [reason, setReason] = useState<ReportReason | ''>('');
  const [text, setText] = useState('');
  const [alsoOn, setAlsoOn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [refused, setRefused] = useState<Refused | null>(null);
  const [ended, setEnded] = useState<Ended | null>(null);
  const other = side === 'owner' ? granteeName(share) : ownerName(share);
  // Done: the report went, or the share was dealt with (a report that
  // failed while the box was checked does not hold the share open).
  const finished = sent || ended !== null;
  const doneRef = useStepFocus<HTMLButtonElement>(finished ? 'done' : 'form');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (reason === '' || finished) return;
    setBusy(true);
    setRefused(null);
    try {
      const req = { share_id: share.id, reason, ...(text.trim() === '' ? {} : { text }) };
      await (request.token !== undefined
        ? api.report(req, { invitationToken: request.token })
        : api.report(req));
      if (live.current) setSent(true);
    } catch (err) {
      if (live.current) {
        if (err instanceof ProblemError && err.problem.code === 'rate_limited')
          setRefused({ busy: true, contact: err.problem.contact ?? null });
        else if (
          err instanceof ProblemError &&
          err.problem.code === 'not_found' &&
          linkInvitation(share, side)
        )
          setRefused({ unfiled: true, contact: err.problem.contact ?? null });
        else setRefused({ text: failText(err) });
      }
    }
    if (also !== null && alsoOn) {
      try {
        await also.run(api);
        void store?.refresh(also.list);
        if (live.current) setEnded({ ok: true });
        request.onEnded?.();
      } catch (err) {
        if (live.current) setEnded({ ok: false, text: failText(err) });
      }
    }
    if (live.current) setBusy(false);
  };

  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <form className="contents" onSubmit={(e) => void submit(e)}>
        <DialogHeader>
          <DialogTitle>Report</DialogTitle>
          <DialogDescription className="flex min-w-0 gap-1">
            <Text value={terminalName(share)} />
            <span aria-hidden="true">·</span>
            <Text value={other} />
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {finished ? (
            <div className="flex flex-col gap-2" role="status">
              {sent ? (
                <Alert variant="success">Report sent.</Alert>
              ) : (
                refused !== null && (
                  <RefusedNote
                    refused={refused}
                    prefix={'unfiled' in refused ? undefined : 'Your report was not sent.'}
                  />
                )
              )}
              {ended?.ok === true && also !== null && <Alert variant="success">{also.done}</Alert>}
              {ended?.ok === false && <Alert variant="destructive">{ended.text}</Alert>}
            </div>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">
                Your report names <Text value={other} /> and this share. The people who run this Lem service
                read it.
              </p>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${ids}-reason`}>Reason</Label>
                <Select
                  id={`${ids}-reason`}
                  required
                  value={reason}
                  disabled={busy}
                  data-autofocus
                  onChange={(e) => setReason(e.target.value as ReportReason | '')}
                >
                  <option value="" disabled>
                    Choose a reason
                  </option>
                  {REPORT_REASONS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${ids}-text`}>What happened (optional)</Label>
                <textarea
                  id={`${ids}-text`}
                  value={text}
                  maxLength={MAX_TEXT}
                  rows={4}
                  disabled={busy}
                  aria-describedby={`${ids}-count`}
                  className="w-full rounded-lg border border-input bg-surface px-3 py-2 text-sm text-foreground focus-visible:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  onChange={(e) => setText(e.target.value)}
                />
                <p id={`${ids}-count`} className="text-xs text-muted-foreground">
                  {text.length} of {MAX_TEXT} characters
                </p>
              </div>
              {also !== null && (
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0 accent-foreground"
                    checked={alsoOn}
                    disabled={busy}
                    onChange={(e) => setAlsoOn(e.target.checked)}
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{also.label}</span>
                </label>
              )}
              {refused !== null && <RefusedNote refused={refused} />}
            </>
          )}
        </DialogBody>
        {finished ? (
          <DialogFooter>
            <Button ref={doneRef} type="button" onClick={close}>
              Done
            </Button>
          </DialogFooter>
        ) : (
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || reason === ''}>
              {busy ? (
                <CircleNotchIcon className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : (
                <FlagIcon aria-hidden="true" />
              )}
              Send report
            </Button>
          </DialogFooter>
        )}
      </form>
    </Dialog>
  );
}

function RefusedNote({ refused, prefix }: { refused: Refused; prefix?: string }) {
  if ('text' in refused)
    return (
      <Alert variant="destructive">
        {prefix !== undefined && `${prefix} `}
        {refused.text}
      </Alert>
    );
  const href = refused.contact === null ? null : mailtoHref(refused.contact);
  if ('unfiled' in refused)
    return (
      <Alert variant="destructive">
        Couldn&apos;t file the report.{' '}
        {refused.contact !== null && href !== null ? (
          <>
            Write to{' '}
            <a href={href} className="font-medium underline underline-offset-4">
              {plain(refused.contact)}
            </a>{' '}
            instead.
          </>
        ) : refused.contact !== null ? (
          <>
            Write to <Text value={refused.contact} className="font-medium" /> instead.
          </>
        ) : (
          'Write to the people who run this Lem service instead.'
        )}
      </Alert>
    );
  return (
    <Alert variant="destructive">
      {prefix !== undefined && `${prefix} `}
      Too many reports right now.{' '}
      {refused.contact !== null && href !== null ? (
        <>
          Write to{' '}
          <a href={href} className="font-medium underline underline-offset-4">
            {plain(refused.contact)}
          </a>{' '}
          instead.
        </>
      ) : refused.contact !== null ? (
        <>
          Write to <Text value={refused.contact} className="font-medium" /> instead.
        </>
      ) : (
        'Try again later.'
      )}
    </Alert>
  );
}
