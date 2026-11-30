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

// Waits until the control plane serves the dashboard over TLS and both
// machines' lem enroll show their codes (all three).

import { existsSync, readFileSync } from 'node:fs';

export default async function globalSetup(): Promise<void> {
  const deadline = Date.now() + 120_000;
  let last = '';
  for (;;) {
    try {
      const r = await fetch('https://app.lem.test/');
      if (!r.ok) throw new Error(`dashboard ${r.status}`);
      const waiting = ['a', 'b', 'c'].filter((m) => {
        const f = `/logs/${m}-enroll.log`;
        return !existsSync(f) || !/type this code/.test(readFileSync(f, 'utf8')) && !/Enrolled as machine/.test(readFileSync(f, 'utf8'));
      });
      if (waiting.length === 0) return;
      last = `no code yet from ${waiting.join(', ')}`;
    } catch (e) {
      last = String(e);
    }
    if (Date.now() > deadline) throw new Error(`topology not ready after 120 s: ${last}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}
