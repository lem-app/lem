// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ShieldWarningIcon } from '@phosphor-icons/react';
import { useLem, useLock } from '@/app-context';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/card';
import { navigate } from '@/lib/router';
import type { News } from '@/lock/keeper';
import { addedOn, knownKeeper } from '@/lock/passkey-kind';

const some = (n: number) => (n === 1 ? 'Passkey' : `${n} passkeys`);

function said({ what, added, removed, passkeys }: News): string {
  switch (what) {
    case 'off':
      return 'Lock turned off';
    case 'again':
      return 'Lock is on again';
    case 'added':
      return `${some(added.length)} added`;
    case 'removed':
      return `${some(removed.length)} removed`;
    case 'changed':
      return 'Passkeys changed';
    case 'count':
      return `Lock has ${passkeys} passkeys`;
  }
}

// Who keeps the one passkey, by Lem's own table: nothing that whoever added it could write.
function detail({ what, added, removed, addedAt }: News): string {
  const [only, more] = what === 'added' ? added : what === 'removed' ? removed : [];
  if (only === undefined || more !== undefined) return '';
  const keeper = knownKeeper(only);
  const on = what === 'added' && addedAt !== null ? `, ${addedOn({ addedAt })}` : '';
  return `${keeper === undefined ? '' : `: ${keeper}`}${on}`;
}

export const noticeText = (n: News): string => `${said(n)}${detail(n)}.`;

export function LockNotice() {
  const { lock } = useLem();
  const { news } = useLock();
  if (news === null) return null;
  const saw = (marked: boolean) => void lock.saw(news, marked).catch(() => {});
  return (
    <Alert
      variant="warning"
      icon={ShieldWarningIcon}
      className="mb-4 py-2 max-md:px-2.5 max-md:[&>svg]:hidden"
      data-testid="lock-notice"
      aria-label="Changes to Lock"
    >
      <div className="flex items-center gap-x-2 gap-y-1.5 md:flex-wrap md:gap-x-3">
        <p className="flex min-w-0 flex-1 flex-wrap gap-x-1 max-md:h-[1lh] max-md:overflow-hidden max-md:text-[13px] md:block md:basis-64">
          <span>
            {said(news)}
            <span className="max-md:hidden">{detail(news)}</span>.
          </span>{' '}
          {news.what !== 'count' && <span className="font-medium whitespace-nowrap">Not you?</span>}
        </p>
        <div className="ml-auto flex shrink-0 gap-1.5">
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              saw(true);
              navigate('/settings');
            }}
          >
            Review
          </Button>
          <Button size="xs" variant="ghost" onClick={() => saw(false)}>
            Dismiss
          </Button>
        </div>
      </div>
    </Alert>
  );
}
