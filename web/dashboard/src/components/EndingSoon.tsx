// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useEffect, useState } from 'react';
import { useLem, useTrust } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import { clock } from '@/lib/utils';

const MINUTE = 60_000;
const LAST_MINUTES = 10 * MINUTE;

// So that nobody is cut off by surprise.
export function EndingSoon() {
  const { signInAgain } = useLem();
  const trust = useTrust();
  const endsAt = trust.trusted ? null : trust.endsAt;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (endsAt === null) return;
    const look = () => setNow(Date.now());
    const timer = setInterval(look, MINUTE / 2);
    document.addEventListener('visibilitychange', look);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', look);
    };
  }, [endsAt]);
  if (endsAt === null || endsAt - now > LAST_MINUTES) return null;
  return (
    <Alert icon={null} className="mb-4 py-2" data-testid="ending-soon">
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1">Signs out at {clock(endsAt)}</p>
        <Button size="xs" className="shrink-0" onClick={signInAgain}>
          Sign in again
        </Button>
      </div>
    </Alert>
  );
}
