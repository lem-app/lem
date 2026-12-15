// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { iceServersFor } from '@lem/runtime/lem-frame.js';
import { RELAY_CAP, RELAY_SLOTS, RELAY_SLOTS_EACH } from './caps';

// The relay as it is deployed: the template every deployment starts from.
const conf = readFileSync(resolve(process.cwd(), '../../deploy/coturn/turnserver.conf'), 'utf8');

// The relay addresses a deployment hands out: one over UDP, one over TLS.
const SERVERS = [
  { urls: ['stun:turn.example:3478'] },
  {
    urls: ['turn:turn.example:3478?transport=udp', 'turns:turn.example:443?transport=tcp'],
    username: '1:h',
    credential: 'c',
  },
];
const relayUrls = (servers: { urls: string[] }[]) =>
  servers.flatMap((s) => s.urls).filter((u) => u.startsWith('turn:') || u.startsWith('turns:'));

describe('the relay cap', () => {
  it("counts against the relay's own limit for one person (user-quota)", () => {
    const quota = /^user-quota=(\d+)$/m.exec(conf)?.[1];
    expect(quota, 'turnserver.conf sets no user-quota').toBeDefined();
    expect(RELAY_SLOTS).toBe(Number(quota));
  });

  it('a relay-only connection gathers on one relay address at a time, so each end holds one allocation', () => {
    // The browser's end, as the frame gathers: UDP first, the others only if UDP gave nothing,
    // never both at once. The machine's end does the same.
    const first = iceServersFor(SERVERS, true, 1);
    const second = iceServersFor(SERVERS, true, 2);
    expect(relayUrls(first.servers)).toEqual(['turn:turn.example:3478?transport=udp']);
    expect(relayUrls(second.servers)).toEqual(['turns:turn.example:443?transport=tcp']);
    const ends = 2;
    expect(RELAY_SLOTS_EACH).toBe(ends * relayUrls(first.servers).length);
  });

  it('is the whole number of relayed connections that fit', () => {
    expect(RELAY_CAP).toBe(Math.floor(RELAY_SLOTS / RELAY_SLOTS_EACH));
    expect(RELAY_CAP).toBe(8);
  });
});
