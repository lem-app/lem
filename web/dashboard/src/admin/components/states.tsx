// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { ReactNode } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert, Skeleton } from '@lem/design-system/react/card';
import { NotFoundPage } from '@/components/NotFound';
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

export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-10 text-center text-sm text-muted-foreground">
      <p className="max-w-md">{children}</p>
      {action}
    </div>
  );
}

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

// Must match the control plane's ids (token.NewID): prefix, then an upper-case Crockford ULID.
const ID_RE: Record<'user' | 'machine', RegExp> = {
  user: /^u_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
  machine: /^m_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
};

// The id comes from the address, which anyone can write: it is shown only when it has the
// shape of a control-plane id (never long text, bidi controls or words).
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
