// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The one control that asks the browser for its notification permission, and only as it is
// pressed (Notifier.turnOn).

import { useId, useSyncExternalStore } from 'react';
import { cn } from '@lem/design-system/react/cn';
import { Switch } from '@lem/design-system/react/switch';
import { useLem, useSignInEnd } from '@/app-context';
import { notifierFor } from '@/runtime/notify';

export const ONLY_TRUSTED = 'Only in a browser you trust.';
export const NO_NOTIFICATIONS = 'This browser shows no notifications for Lem';

// absent: what is shown where the browser has none for this page.
export function BrowserNotifications({ absent = false }: { absent?: boolean }) {
  const lem = useLem();
  const trusted = useSignInEnd() === null;
  const notifier = notifierFor(lem.session.user.id);
  const state = useSyncExternalStore(notifier.subscribe, notifier.snapshot);
  const id = useId();
  const none = trusted ? (state === 'unsupported' ? NO_NOTIFICATIONS : null) : ONLY_TRUSTED;
  if (none !== null) return absent ? <p className="text-sm text-muted-foreground">{none}</p> : <span />;
  const blocked = state === 'blocked' ? 'Notifications are blocked in this browser' : undefined;
  return (
    <div className="flex items-center gap-2.5" title={blocked}>
      <Switch
        aria-labelledby={id}
        checked={state === 'on'}
        disabled={state === 'blocked'}
        title={blocked}
        onCheckedChange={(on) => {
          if (on) void notifier.turnOn();
          else notifier.turnOff();
        }}
      />
      <span id={id} className={cn('text-sm', blocked !== undefined && 'text-muted-foreground')}>
        Browser notifications
      </span>
    </div>
  );
}
