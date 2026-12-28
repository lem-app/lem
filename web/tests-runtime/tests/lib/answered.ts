// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { D } from './rt.ts';

/** The addresses the control plane has answered in full since `since` (ms). */
export async function cpAnswered(since: number): Promise<string[]> {
  return (await (await fetch(`${D}/__rt/answered?since=${since}`)).json()) as string[];
}
