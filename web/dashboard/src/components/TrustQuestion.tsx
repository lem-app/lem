// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { CircleNotchIcon } from '@phosphor-icons/react';
import { useId, useState } from 'react';
import { ProblemError, stepUpUrl, type Api } from '@/api/client';
import type { MeResponse } from '@/api/types';
import { LemLogo } from '@/components/brand';
import { Button } from '@/components/ui/button';
import { Alert, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Viewport } from '@/components/Viewport';
import { signInReturn } from '@/lib/own-tab';
import { leavePage, tabStorage } from '@/lib/sharing';
import { sayNo, trustOf } from '@/session/trust';

// Neither button is focused in advance: a key still held from the sign-in must not answer.
export function TrustQuestion({
  api,
  session,
  answered,
}: {
  api: Pick<Api, 'me' | 'trustBrowser' | 'untrustBrowser'>;
  session: Pick<MeResponse, 'session_id'>;
  answered: () => void;
}) {
  const title = useId();
  const [busy, setBusy] = useState<'trust' | 'no' | null>(null);
  const [failed, setFailed] = useState<'again' | 'late' | null>(null);

  const trust = async () => {
    setBusy('trust');
    setFailed(null);
    try {
      await api.trustBrowser();
    } catch (e) {
      // The browser may be trusted all the same: only the answer was lost.
      const me = await api.me().catch(() => undefined);
      if (me === undefined || (me !== null && !trustOf(me).trusted)) {
        setBusy(null);
        setFailed(e instanceof ProblemError && e.problem.code === 'reauth_required' ? 'late' : 'again');
        return;
      }
    }
    answered();
  };
  const notNow = () => {
    setBusy('no');
    void sayNo(tabStorage(), session, () => api.untrustBrowser()).then(answered);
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
            <CardDescription role={failed === 'late' ? 'alert' : undefined}>
              {failed === 'late'
                ? 'Sign in again to trust this browser.'
                : "If this is your own device, you can stay signed in. Otherwise you'll be signed out when you close this browser, and after 12 hours at most."}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 px-5 pb-7 pt-4 sm:px-7">
            {failed === 'again' && (
              <Alert variant="destructive">This browser couldn&apos;t be trusted. Try again.</Alert>
            )}
            <div className="grid grid-cols-2 gap-3">
              {failed === 'late' ? (
                <Button
                  size="lg"
                  disabled={busy !== null}
                  onClick={() => leavePage.to(stepUpUrl(signInReturn(location.pathname)))}
                >
                  Sign in again
                </Button>
              ) : (
                <Button
                  size="lg"
                  disabled={busy !== null}
                  aria-busy={busy === 'trust'}
                  onClick={() => void trust()}
                >
                  {busy === 'trust' && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
                  Trust
                </Button>
              )}
              <Button
                size="lg"
                variant="outline"
                disabled={busy !== null}
                aria-busy={busy === 'no'}
                onClick={notNow}
              >
                {busy === 'no' && <CircleNotchIcon className="animate-spin" aria-hidden="true" />}
                Not now
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </Viewport>
  );
}
