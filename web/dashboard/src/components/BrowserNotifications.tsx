// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The one control that asks the browser for its notification permission, and only as it is
// pressed (Notifier.turnOn).

import { useId, useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { notifierFor } from '@/runtime/notify';

export const NO_NOTIFICATIONS = 'This browser shows no notifications for Lem';

// absent: what is shown where the browser has none for this page.
export function BrowserNotifications({ absent = false }: { absent?: boolean }) {
  const lem = useLem();
  const notifier = notifierFor(lem.session.user.id);
  const state = useSyncExternalStore(notifier.subscribe, notifier.snapshot);
  const id = useId();
  if (state === 'unsupported')
    return absent ? <p className="text-sm text-muted-foreground">{NO_NOTIFICATIONS}</p> : <span />;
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
