// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon } from '@phosphor-icons/react';
import { useId, useState } from 'react';
import { LemLogo } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import {
  Alert,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@lem/design-system/react/card';
import { Viewport } from '@/components/Viewport';

export const NOT_TRUSTED = "This browser couldn't be trusted. Try again.";

// Neither button is focused in advance: a key still held from the sign-in must not answer.
// failed: Trust was pressed, the person signed in again for it, and it was not taken. trust: false where the
// press could not be kept for that sign-in.
export function TrustQuestion({
  failed: before,
  trust,
  sayNo,
}: {
  failed: boolean;
  trust: () => boolean;
  sayNo: () => Promise<void>;
}) {
  const title = useId();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(before);
  const notNow = () => {
    setBusy(true);
    void sayNo();
  };

  return (
    <Viewport className="px-4 py-10">
      <div className="flex w-full max-w-[400px] flex-col gap-6">
        <LemLogo className="h-7 self-center" />
        <Card aria-labelledby={title}>
          <CardHeader className="items-center gap-2 px-5 pb-2 pt-7 text-balance text-center sm:px-7">
            <CardTitle id={title} className="text-xl">
              Trust this browser?
            </CardTitle>
            <CardDescription>
              If this is your own device, you can stay signed in. Otherwise you&apos;ll be signed out when you
              close this browser, and after 12 hours at most.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 px-5 pb-7 pt-4 sm:px-7">
            {failed && <Alert variant="destructive">{NOT_TRUSTED}</Alert>}
            <div className="grid grid-cols-2 gap-3">
              <Button size="lg" disabled={busy} onClick={() => setFailed(!trust())}>
                Trust
              </Button>
              <Button size="lg" variant="outline" disabled={busy} aria-busy={busy} onClick={notNow}>
                {busy && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
                Not now
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </Viewport>
  );
}
