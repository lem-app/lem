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

// Waits until the fake control plane serves and both fake machines are on
// their control channels.

export default async function globalSetup(): Promise<void> {
  const deadline = Date.now() + 60_000;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const r = await fetch('https://app.lem.test/__rt/state');
      const s = (await r.json()) as { hosts: string[]; host_keys: string[]; mutations: string[] };
      if (s.hosts.includes('m_01JDX5Q0Z8K3M4N5P6R7S8T9MA') && s.hosts.includes('m_01JDX5Q0Z8K3M4N5P6R7S8T9MB') && s.host_keys.length >= 2) {
        console.log(`runtime harness ready; mutations: ${s.mutations.join(', ') || 'none'}`);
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
