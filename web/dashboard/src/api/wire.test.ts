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

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HttpBodies } from './types';
import { decodeHttp, decodeSignaling, encodeOperation, encodeSignaling, WireError } from './wire';

interface Case {
  id: string;
  name: string;
  json: string;
  ok: boolean;
}
const vectors = (channel: string): Case[] =>
  (
    JSON.parse(
      readFileSync(resolve(process.cwd(), `../../protocol/vectors/wire/${channel}.json`), 'utf8'),
    ) as { cases: Case[] }
  ).cases;

const DECODED: (keyof HttpBodies)[] = [
  'me.response',
  'machine.list.response',
  'resource.list.response',
  'connection.create.response',
  'operation.create.response',
  'enrollment.lookup.response',
  'session.list.response',
  'problem',
];

describe('the client decodes exactly what the contract accepts', () => {
  it('http golden vectors', () => {
    let n = 0;
    for (const c of vectors('http')) {
      if (!DECODED.includes(c.name as keyof HttpBodies)) continue;
      const run = () => decodeHttp(c.name as keyof HttpBodies, c.json);
      if (c.ok) expect(run, c.id).not.toThrow();
      else expect(run, c.id).toThrow(WireError);
      n++;
    }
    expect(n).toBeGreaterThan(30);
  });

  it('signaling golden vectors, inbound', () => {
    let n = 0;
    for (const c of vectors('signaling')) {
      if (['connection.open', 'connection.answer', 'connection.client_error', 'tab.auth'].includes(c.name))
        continue;
      const run = () => decodeSignaling(c.json);
      if (c.ok) expect(run, c.id).not.toThrow();
      else expect(run, c.id).toThrow();
      n++;
    }
    expect(n).toBeGreaterThan(20);
  });

  it('refuses an unknown member, and a case-folded duplicate', () => {
    const ok = '{"key":"k1"}';
    expect(decodeHttp('operation.create.response', ok).key).toBe('k1');
    expect(() => decodeHttp('operation.create.response', '{"key":"k1","extra":1}')).toThrow(WireError);
    expect(() => decodeHttp('operation.create.response', '{"key":"k1","KEY":"k2"}')).toThrow(WireError);
  });

  it('refuses to send a malformed outbound message', () => {
    expect(() =>
      encodeSignaling({ type: 'connection.open', cid: 'short' }, '01JDX5Q0Z8K3M4N5P6R7S8T9AB'),
    ).toThrow(WireError);
    expect(() =>
      encodeOperation({
        kind: 'terminal.create',
        key: 'k',
        target: { kind: 'machine', id: 'm' },
        args: { label: 'bad‮label', cols: 80, rows: 24 },
      }),
    ).toThrow(WireError);
  });
});
