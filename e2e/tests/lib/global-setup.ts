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

// Waits until the topology is up: the control server answers over TLS and
// every trusted listener has printed its URL and then "Ready", which the
// agent prints only after the server acknowledged its registration.
//
// Deliberately not by asking each listener for an offer: an offer nobody
// answers holds one of the listener's ten pre-authentication slots for two
// minutes, and the tests need those slots.

import { CONTROL, TRUSTED_LISTENERS, listenerReady, sleep } from './topology.ts';

export default async function globalSetup(): Promise<void> {
  const deadline = Date.now() + 90_000;
  let last = '';
  for (;;) {
    try {
      const r = await fetch(`${CONTROL}/status`);
      if (!r.ok) throw new Error(`/status ${r.status}`);
      const missing = TRUSTED_LISTENERS.filter((n) => !listenerReady(n));
      if (missing.length === 0) return;
      last = `not registered: ${missing.join(', ')}`;
    } catch (e) {
      last = String(e);
    }
    if (Date.now() > deadline) throw new Error(`topology not ready after 90 s: ${last}`);
    await sleep(1000);
  }
}
