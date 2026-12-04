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

import { ArrowLeftIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { Eyebrow } from '@/components/brand';
import { Button } from '@/components/ui/button';
import {
  Alert,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Skeleton,
} from '@/components/ui/card';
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

/** "No user u_… on this control plane." with a way back. */
export function NotFoundCard({ text, back, backLabel }: { text: string; back: string; backLabel: string }) {
  return (
    <Card className="mx-auto mt-8 max-w-md">
      <CardHeader className="items-center p-8 pb-2 text-center">
        <Eyebrow>404</Eyebrow>
        <CardTitle className="text-xl">Not found</CardTitle>
        <CardDescription className="break-all">{text}</CardDescription>
      </CardHeader>
      <CardContent className="flex justify-center p-8 pt-4">
        <Button variant="outline" onClick={() => navigate(back)}>
          <ArrowLeftIcon aria-hidden="true" />
          {backLabel}
        </Button>
      </CardContent>
    </Card>
  );
}
