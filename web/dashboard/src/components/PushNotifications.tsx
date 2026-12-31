// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The one switch for push notifications: a press on it is the only thing that asks the browser
// (Pusher.turnOn). Where the browser has no push for Lem there is no switch.

import { useId, useSyncExternalStore } from 'react';
import { cn } from '@lem/design-system/react/cn';
import { Switch } from '@lem/design-system/react/switch';
import { useLem, useSignInEnd } from '@/app-context';
import { pusherFor, type Pusher } from '@/runtime/push';

// An iPhone or iPad in Safari: a site has push there only as a Home Screen app.
export const ADD_TO_HOME = 'For notifications with Lem closed, add Lem to the Home Screen and open it there';

export function PushNotifications({ pusher }: { pusher?: Pusher }) {
  const lem = useLem();
  const trusted = useSignInEnd() === null;
  const p = pusher ?? pusherFor(lem.session.user.id);
  const state = useSyncExternalStore(p.subscribe, p.snapshot);
  const id = useId();
  if (!trusted || state === 'unsupported') return null;
  if (state === 'homescreen') return <p className="text-sm text-muted-foreground">{ADD_TO_HOME}</p>;
  const blocked = state === 'blocked' ? 'Notifications are blocked in this browser' : undefined;
  return (
    <div className="flex items-center gap-2.5" title={blocked}>
      <Switch
        aria-labelledby={id}
        checked={state === 'on'}
        disabled={state === 'blocked'}
        title={blocked}
        onCheckedChange={(on) => {
          if (on) void p.turnOn();
          else void p.turnOff();
        }}
      />
      <span id={id} className={cn('text-sm', blocked !== undefined && 'text-muted-foreground')}>
        Push notifications
      </span>
    </div>
  );
}
