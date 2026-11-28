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

// The known-failing ratchet: e2e/known-failing.txt names the tests expected
// to fail today, each with the ADR-0001 defect it waits on. See e2e/README.md.
//
// A line is `<defect> <key>`, the key being `<project> › <describe> › <title>`.
// Blank lines and lines starting with '#' are ignored.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const KNOWN_FAILING_PATH = fileURLToPath(new URL('../../known-failing.txt', import.meta.url));

/**
 * Prefix of the message on every assertion of a secure property. A listed
 * test must fail on one of these: failing anywhere else (a timeout, a broken
 * precondition) is a failure for another reason, and fails the run.
 */
export const SECURE = '[secure]';

export interface KnownFailing {
  defect: string;
  key: string;
  line: number;
}

export function loadKnownFailing(path = KNOWN_FAILING_PATH): Map<string, KnownFailing> {
  const out = new Map<string, KnownFailing>();
  const lines = readFileSync(path, 'utf8').split('\n');
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const m = /^(\S+)\s+(.+)$/.exec(line);
    if (m === null || m[1] === undefined || m[2] === undefined) {
      throw new Error(`${path}:${i + 1}: expected "<defect> <project> › <title>"`);
    }
    if (out.has(m[2])) throw new Error(`${path}:${i + 1}: duplicate entry ${m[2]}`);
    out.set(m[2], { defect: m[1], key: m[2], line: i + 1 });
  });
  return out;
}

export function testKey(project: string, titles: readonly string[]): string {
  return [project, ...titles].join(' › ');
}
