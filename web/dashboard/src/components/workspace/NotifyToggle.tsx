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

/**
 * Notifications, on or off (runtime/notify.ts): the one place the browser's
 * permission is asked, in the user's click. Not shown where the browser
 * has no notifications. With LEM_PANES off it is in the tab strip; with it
 * on, at the sidebar's foot beside View, or in the strip the hidden sidebar
 * leaves (`ghost`: drawn as the buttons beside it).
 */

import { BellSimpleIcon, BellSimpleSlashIcon } from '@phosphor-icons/react';
import { useContext, useSyncExternalStore } from 'react';
import { LemContext } from '@/app-context';
import { Button } from '@/components/ui/button';
import { notifierFor, type Notifier } from '@/runtime/notify';

function Toggle({ notifier, ghost }: { notifier: Notifier; ghost: boolean }) {
  const state = useSyncExternalStore(notifier.subscribe, notifier.snapshot);
  if (state === 'unsupported') return null;
  const on = state === 'on';
  return (
    <Button
      size={ghost ? 'icon-sm' : 'sm'}
      variant={ghost ? 'ghost' : 'outline'}
      className="max-md:hidden"
      aria-label="Notifications"
      aria-pressed={on}
      disabled={state === 'blocked'}
      title={
        state === 'blocked'
          ? 'Notifications are blocked in this browser'
          : on
            ? 'Notifications on'
            : 'Notifications off'
      }
      data-testid="notify-toggle"
      data-state={state}
      onClick={() => {
        if (on) notifier.turnOff();
        else void notifier.turnOn();
      }}
    >
      {on ? <BellSimpleIcon aria-hidden="true" /> : <BellSimpleSlashIcon aria-hidden="true" />}
    </Button>
  );
}

export function NotifyToggle({ ghost = false }: { ghost?: boolean }) {
  const lem = useContext(LemContext);
  if (lem === null) return null;
  return <Toggle notifier={notifierFor(lem.session.user.id)} ghost={ghost} />;
}
