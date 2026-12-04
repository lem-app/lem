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

/**
 * Dashboard features that need a newer engine, by the engine release that
 * first has each (ADR-0005 implementation notes, T). By version number, so
 * an entry is right once that release is out; an engine whose version does
 * not parse (lem-dev, unknown) is "cannot tell", and gets no hint.
 */

import { compareVersions, parseVersion } from '@/lib/engine-version';

export const ENGINE_FEATURES = {
  /** Scrolling back with touch at the shell prompt: the terminal stream's
   * tag 5, which scrolls the pane's tmux history (engine, PR #161). */
  touchScrollback: 'v0.1.4',
  /** Renaming a terminal or an app: operations terminal.rename and
   * app.rename (ADR-0004 implementation notes, R). An older engine refuses
   * them as not_found. */
  rename: 'v0.1.4',
} as const;

export type EngineFeature = keyof typeof ENGINE_FEATURES;

/** The version `feature` needs when this engine is known to be older than
 * it; null when the engine has it or its version cannot tell. A pre-release
 * of that version counts as having it (its release candidates carry it). */
export function newerEngineNeeded(feature: EngineFeature, engineVersion: string | undefined): string | null {
  const need = ENGINE_FEATURES[feature];
  const have = parseVersion(engineVersion);
  const min = parseVersion(need);
  if (have === null || min === null) return null;
  const release = { major: have.major, minor: have.minor, patch: have.patch };
  return compareVersions(release, min) < 0 ? need : null;
}

/** Whether this engine's version says it has `feature` (false when it
 * cannot tell). */
export function engineHas(feature: EngineFeature, engineVersion: string | undefined): boolean {
  return parseVersion(engineVersion) !== null && newerEngineNeeded(feature, engineVersion) === null;
}
