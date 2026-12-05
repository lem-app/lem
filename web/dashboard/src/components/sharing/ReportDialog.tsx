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
 */

import { CircleNotchIcon, FlagIcon } from '@phosphor-icons/react';
import { useId, useState, type FormEvent } from 'react';
import { ProblemError } from '@/api/client';
import type { ReportReason } from '@/api/types';
import { useLem } from '@/app-context';
import type { DialogProps } from '@/components/dialogs/controller';
import { useLive } from '@/components/dialogs/use-live';
import { Button } from '@/components/ui/button';
import { Alert, Label, Select } from '@/components/ui/card';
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
import { Text } from './bits';

const MAX_TEXT = 4000;

type Refused = { contact: string | null } | { text: string };

export function ReportDialog({ request, close }: DialogProps<'report'>) {
  const { api } = useLem();
  const live = useLive();
  const ids = useId();
  const { share, side } = request;
  const [reason, setReason] = useState<ReportReason | ''>('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [refused, setRefused] = useState<Refused | null>(null);
  const other = side === 'owner' ? granteeName(share) : ownerName(share);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (reason === '') return;
    setBusy(true);
    setRefused(null);
    try {
      await api.report({ share_id: share.id, reason, ...(text.trim() === '' ? {} : { text }) });
      if (live.current) setSent(true);
    } catch (err) {
      if (!live.current) return;
      if (err instanceof ProblemError && err.problem.code === 'rate_limited')
        setRefused({ contact: err.problem.contact ?? null });
      else setRefused({ text: failText(err) });
    } finally {
      if (live.current) setBusy(false);
    }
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
        <DialogBody className={sent ? 'pb-5' : undefined}>
          {sent ? (
            <Alert variant="success">
              Report sent. You can also {side === 'owner' ? 'stop sharing' : 'leave the share or decline it'}.
            </Alert>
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
              {refused !== null && <RefusedNote refused={refused} />}
            </>
          )}
        </DialogBody>
        {!sent && (
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={busy || reason === ''}>
              {busy ? (
                <CircleNotchIcon className="animate-spin" aria-hidden="true" />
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

function RefusedNote({ refused }: { refused: Refused }) {
  if ('text' in refused) return <Alert variant="destructive">{refused.text}</Alert>;
  const href = refused.contact === null ? null : mailtoHref(refused.contact);
  return (
    <Alert variant="destructive">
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
