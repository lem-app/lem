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

// Tests' stand-ins for notifications (runtime/notify.ts) and the page's
// visibility.

import { vi } from 'vitest';

/** A stand-in for the browser's Notification that records what it shows
 * ("title|body"). */
export function fakeApi(permission: NotificationPermission, shown: string[]) {
  const C = function (this: { onclick: unknown; close(): void }, title: string, opts?: NotificationOptions) {
    shown.push(`${title}|${opts?.body ?? ''}`);
    this.onclick = null;
    this.close = () => {};
  } as unknown as {
    new (title: string, options?: NotificationOptions): { onclick: unknown; close(): void };
    permission: NotificationPermission;
    requestPermission: () => Promise<NotificationPermission>;
  };
  C.permission = permission;
  C.requestPermission = vi.fn(() => Promise.resolve(permission));
  return C;
}

/** The page's visibility as tests set it (removed by resetVisibility). */
export function setVisibility(v: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });
}

export function resetVisibility(): void {
  Reflect.deleteProperty(document, 'visibilityState');
}

/** The page hidden, until restore (visible). */
export function hide(): { restore: () => void } {
  setVisibility('hidden');
  return { restore: () => setVisibility('visible') };
}
