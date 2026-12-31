// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { ShieldWarningIcon } from '@phosphor-icons/react';
import { Button } from '@lem/design-system/react/button';
import { Alert } from '@lem/design-system/react/card';
import { useLem, useLock } from '@/app-context';
import { navigate } from '@/lib/router';
import { settingsPath } from '@/lib/settings-pages';
import type { News } from '@/lock/keeper';
import { addedOn, knownKeeper } from '@/lock/passkey-kind';

const some = (n: number) => (n === 1 ? 'Passkey' : `${n} passkeys`);

function said({ what, added, removed, passkeys }: News): string {
  switch (what) {
    case 'off':
      return 'Lock turned off';
    case 'again':
      return `Lock is on again${passkeys > 1 ? `, with ${passkeys} passkeys` : ''}`;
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

// The part of it that a phone has room for.
const short = (n: News): string =>
  n.what === 'again' && n.passkeys > 1 ? said({ ...n, what: 'count' }) : said(n);

// count: only the number of passkeys, which nobody did anything for. Without it, all other news.
export function LockNotice({ count = false }: { count?: boolean }) {
  const { lock } = useLem();
  const { news } = useLock();
  if (news === null || (news.what === 'count') !== count) return null;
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
            <span className="md:hidden">{short(news)}.</span>
            <span className="max-md:hidden">{noticeText(news)}</span>
          </span>{' '}
          {!count && <span className="font-medium whitespace-nowrap">Not you?</span>}
        </p>
        <div className="ml-auto flex shrink-0 gap-1.5">
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              // Settings has no page for a lock that is off where Lock is not offered, so nothing there marks it.
              if (news.what === 'off') void lock.saw(news).catch(() => {});
              else lock.review(news);
              navigate(settingsPath('lock'));
            }}
          >
            Review
          </Button>
          <Button size="xs" variant="ghost" onClick={() => void lock.saw(news).catch(() => {})}>
            Dismiss
          </Button>
        </div>
      </div>
    </Alert>
  );
}
