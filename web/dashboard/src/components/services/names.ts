// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { ServiceItem } from '@/api/types';
import { freeTyped, isTyped } from '@/lib/typed-names';

export function whyNotNamed(name: string, taken: readonly ServiceItem[]): string | null {
  if (name === '') return null;
  if (!isTyped(name)) return 'Lower-case letters, digits and hyphens, 31 at most.';
  const isTaken = (n: string) => taken.some((s) => s.label === n);
  return isTaken(name)
    ? `This machine already has a service named ${name}. Try ${freeTyped(name, isTaken)}.`
    : null;
}
