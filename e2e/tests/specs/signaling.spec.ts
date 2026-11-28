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

// ADR-0001 defects 1-3, at the signaling layer. Each test asserts the SECURE
// behaviour, so each fails until its defect is fixed; known-failing.txt lists
// them. Preconditions are checked with plain assertions and the secure
// property with a [secure] one, so a listed test that breaks for another
// reason fails the run (see lib/ratchet-reporter.ts).
//
// Based on the P1-A spike's claims/claim_{a,b,d}.py.

import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SECURE, expect, test } from '../lib/fixtures.ts';
import { SignalingSocket, isType, requestOffer, turnCredentials } from '../lib/signaling.ts';
import { TURN_SECRET, listener, listenerLog, sleep } from '../lib/topology.ts';

/**
 * The longest TURN credential lifetime the hardened control plane may mint.
 * Provisional: ADR-0001 says only that 24 h is a defect. The hardening
 * workstream sets the real number; change it here when it does.
 */
const MAX_TURN_TTL_S = 600;

test.describe('ADR-0001 #1 signaling TLS', () => {
  test('an agent that does not trust the signaling certificate never registers', async () => {
    // agent-untrusted runs the same image as the other agents, without
    // LEM_CA_FILE: its trust store is Debian's, which lacks this run's CA.
    // The agent prints "Ready" only once the server has acknowledged its
    // registration. The trusted agents are registered by now (global setup),
    // so 10 s more is ample for this one to have tried.
    await sleep(10_000);
    const log = listenerLog('agent-untrusted-shell');
    expect(log, 'agent-untrusted never started').toMatch(/^URL: /m);
    const l = listener('agent-untrusted-shell');
    expect(log, `${SECURE} the agent registered over TLS it could not verify`).not.toMatch(/^Ready$/m);
    // And the server agrees: the UID has no device behind it.
    const { offer } = await requestOffer(l.uid);
    expect(offer, `${SECURE} the agent registered over TLS it could not verify (it answered an offer)`).toBeNull();
  });

  // The connector path. The connector container (e2e/config/connector.sh)
  // runs `lem connect <agent-a-shell URL> -- echo ...` twice: with
  // LEM_CA_FILE naming the run's CA, and without it.
  test('a connector that trusts the CA runs a command over lem connect', async () => {
    const log = await connectorLog('trusted');
    expect(log, 'the trusted connector did not run its command').toContain(CONNECTOR_MARK);
    expect(log, 'the trusted connector did not exit 0').toMatch(/^exit=0$/m);
  });

  test('a connector that does not trust the signaling certificate refuses to connect', async () => {
    // The trusted attempt ran first and proves the listener was reachable.
    expect(await connectorLog('trusted'), 'the trusted connector did not get through').toContain(CONNECTOR_MARK);
    const log = await connectorLog('untrusted');
    expect(
      { ranCommand: log.includes(CONNECTOR_MARK), refusedCertificate: /x509|certificate/i.test(log) },
      `${SECURE} lem connect went through over TLS it could not verify:\n${log}`,
    ).toEqual({ ranCommand: false, refusedCertificate: true });
    expect(log, 'the untrusted connector exited 0').not.toMatch(/^exit=0$/m);
  });
});

const CONNECTOR_MARK = 'connector-ran-on-agent-a';

/** A finished connector attempt's log; each attempt takes at most ~20 s. */
async function connectorLog(name: 'trusted' | 'untrusted'): Promise<string> {
  const deadline = Date.now() + 75_000; // inside the 90 s test timeout
  for (;;) {
    try {
      return readFileSync(`/logs/connector-${name}.log`, 'utf8');
    } catch {
      if (Date.now() > deadline) throw new Error(`/logs/connector-${name}.log never appeared`);
      await sleep(1000);
    }
  }
}

test.describe('ADR-0001 #2 listener registration', () => {
  test('an unauthenticated connector cannot evict a registered listener', async () => {
    const victim = listener('agent-b-victim');
    // Step 1: as a connector knowing only the UID, read the device's public
    // key off the offer the server relays.
    const { offer } = await requestOffer(victim.uid);
    expect(offer, 'the victim listener is not reachable before the attack').not.toBeNull();
    const pubkey = offer?.device_pubkey;
    expect(typeof pubkey, 'the offer carries no device_pubkey to replay').toBe('string');

    // Step 2: register that key for the UID, proving nothing.
    const rogue = await SignalingSocket.open(`/ws/device/${victim.uid}`);
    rogue.send({ type: 'register', protocol: 3, public_key: pubkey });
    const reply = await rogue.next(isType('registered', 'error'), 10_000);
    await sleep(3000);
    rogue.close();
    await sleep(1000);

    const evicted = /taken over/i.test(listenerLog('agent-b-victim'));
    const after = await requestOffer(victim.uid);
    expect(
      { rogueAccepted: reply?.type === 'registered', victimEvicted: evicted, victimReachable: after.offer !== null },
      `${SECURE} replaying a listener's public key must neither register nor evict it`,
    ).toEqual({ rogueAccepted: false, victimEvicted: false, victimReachable: true });
  });
});

test.describe('ADR-0001 #3 TURN credentials', () => {
  test(`TURN credentials live at most ${MAX_TURN_TTL_S} s`, async () => {
    const { offer } = await requestOffer(listener('agent-a-app').uid);
    expect(offer, 'no offer').not.toBeNull();
    const creds = offer === null ? [] : turnCredentials(offer);
    // Once #3 is fixed an unauthenticated connector gets no credential at
    // all; this test must then obtain one as an authenticated connector.
    expect(creds.length, 'no TURN credential to inspect: authenticate this connector').toBeGreaterThan(0);
    for (const c of creds) {
      const expected = createHmac('sha1', TURN_SECRET).update(c.username).digest('base64');
      expect(c.credential, 'not a coturn REST credential for this secret').toBe(expected);
      const ttl = Number.parseInt(c.username.split(':')[0] ?? '', 10) - Math.floor(Date.now() / 1000);
      expect(ttl, `${SECURE} TURN credential lifetime is ${ttl} s (${(ttl / 3600).toFixed(2)} h)`).toBeLessThanOrEqual(
        MAX_TURN_TTL_S,
      );
    }
  });

  test('an unauthenticated connector is given no TURN credential', async () => {
    const { offer, error } = await requestOffer(listener('agent-b-shell').uid);
    expect(offer !== null || error !== null, 'the control server answered neither offer nor error').toBe(true);
    const creds = offer === null ? [] : turnCredentials(offer);
    expect(creds, `${SECURE} TURN credentials minted to a connector that presented nothing`).toEqual([]);
  });

  test('the connector endpoint rate-limits one address', async () => {
    // A UID no device has: each socket costs the server only its 3 s
    // not-found delay, and no device sees anything.
    const uid = 'AAAAAAAAAAAAAAAAAAAAAA';
    const attempts = 60;
    const results = await Promise.allSettled(
      Array.from({ length: attempts }, () => SignalingSocket.open(`/ws/client/${uid}`)),
    );
    let accepted = 0;
    for (const r of results) {
      if (r.status === 'fulfilled') {
        accepted++;
        r.value.close();
      }
    }
    expect(accepted, 'not even one connection was accepted').toBeGreaterThan(0);
    expect(
      accepted,
      `${SECURE} ${attempts} simultaneous connector sockets from one address, all accepted`,
    ).toBeLessThan(attempts);
  });
});
