// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Waits until the fake control plane serves and both fake machines are on
// their control channels.

export default async function globalSetup(): Promise<void> {
  const deadline = Date.now() + 60_000;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const r = await fetch('https://app.lem.test/__rt/state');
      const s = (await r.json()) as { hosts: string[]; host_keys: string[] };
      if (s.hosts.includes('m_01JDX5Q0Z8K3M4N5P6R7S8T9MA') && s.hosts.includes('m_01JDX5Q0Z8K3M4N5P6R7S8T9MB') && s.host_keys.length >= 2) {
        console.log('runtime harness ready');
        return;
      }
      last = JSON.stringify(s.hosts);
    } catch (e) {
      last = String(e);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`harness not ready: ${last}`);
}
