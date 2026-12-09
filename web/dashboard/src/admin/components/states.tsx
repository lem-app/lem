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

// Loading, empty, error and not-found (docs/design/admin.md §4.1): the
// frame renders at once with skeletons; an empty list says what would be
// there; a failure says what failed and what to try.

import type { ReactNode } from 'react';
import { NotFoundPage } from '@/components/NotFound';
import { Button } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/card';
import { AdminError, describeError } from '../api/client';
import { navigate } from '../router';

export function SkeletonRows({ rows = 6 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-2.5 px-5 pb-5" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-8 w-full" />
      ))}
    </div>
  );
}

export function SkeletonTiles({ n = 4 }: { n?: number }) {
  return (
    <div
      className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
      aria-busy="true"
      aria-label="Loading"
    >
      {Array.from({ length: n }, (_, i) => (
        <Skeleton key={i} className="h-32 rounded-xl" />
      ))}
    </div>
  );
}

/** A list with nothing in it: what would be here, and why it is empty. */
export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-10 text-center text-sm text-muted-foreground">
      <p className="max-w-md">{children}</p>
      {action}
    </div>
  );
}

/** A failed read, with Try again. */
export function ErrorAlert({ error, what, onRetry }: { error: unknown; what: string; onRetry?: () => void }) {
  return (
    <Alert variant="destructive">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span>{describeError(error, what)}</span>
        {onRetry !== undefined && (
          <Button size="xs" variant="destructive-outline" onClick={onRetry}>
            Try again
          </Button>
        )}
      </div>
    </Alert>
  );
}

export function isNotFound(error: unknown): boolean {
  return error instanceof AdminError && error.kind === 'not_found';
}

/** The control plane's ids (token.NewID): the prefix, then a ULID in
 * upper-case Crockford base32. */
const ID_RE: Record<'user' | 'machine', RegExp> = {
  user: /^u_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
  machine: /^m_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
};

/** The not-found page, as the dashboard's (lem.gg's 404): its title, what
 * was not found, and a way back. The id comes from the address, which
 * anyone can write: it is named, in a sentence, only when it has the shape
 * of one of the control plane's ids; anything else (long text, bidi
 * controls, words) is not shown at all. */
export function NotFoundCard({
  title,
  what,
  back,
  backLabel,
}: {
  title?: string;
  what?: { kind: 'user' | 'machine'; id: string };
  back: string;
  backLabel: string;
}) {
  const named = what !== undefined && ID_RE[what.kind].test(what.id) ? what : undefined;
  return (
    <NotFoundPage title={title} backLabel={backLabel} onBack={() => navigate(back)} className="mt-8">
      {named !== undefined && (
        <span data-testid="not-found-id">
          No {named.kind} <code className="font-mono text-[13px]">{named.id}</code> on this control plane.
        </span>
      )}
    </NotFoundPage>
  );
}
