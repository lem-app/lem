// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Waits until the dashboard answers over TLS and every machine's lem enroll
// waits: a's with its link shown, b's and c's for a line (or already added).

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
        const s = existsSync(f) ? readFileSync(f, 'utf8') : '';
        if (s.includes('Added to Lem by')) return false;
        return m === 'a' ? !/\/add#k=/.test(s) : !existsSync(`/logs/${m}-enroll.line`);
      });
      if (waiting.length === 0) return;
      last = `not waiting yet: ${waiting.join(', ')}`;
    } catch (e) {
      last = String(e);
    }
    if (Date.now() > deadline) throw new Error(`topology not ready after 120 s: ${last}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}
