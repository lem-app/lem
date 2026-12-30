// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { log } from './lem.ts';

/** The addresses the edge has sent the whole answer for since `since` (ms): e2e/config/nginx.conf.template. */
export async function cpAnswered(since: number): Promise<string[]> {
  return answeredIn(log('edge.log'), since);
}

export function answeredIn(lines: string, since: number): string[] {
  return lines
    .split('\n')
    .map((l) => l.split(' '))
    .filter(([at, whole]) => Number(at) * 1000 >= since && whole === 'OK')
    .map(([, , url]) => url ?? '');
}
