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

import { compareVersions, parseVersion } from '@/lib/engine-version';

export const ENGINE_FEATURES = {
  touchScrollback: 'v0.1.4',
  rename: 'v0.1.4',
  sharing: 'v0.1.7',
  appDiscovery: 'v0.1.8',
  appSharing: 'v0.1.9',
} as const;

export type EngineFeature = keyof typeof ENGINE_FEATURES;

// A pre-release of that version counts as having it: its release candidates carry it.
export function newerEngineNeeded(feature: EngineFeature, engineVersion: string | undefined): string | null {
  const need = ENGINE_FEATURES[feature];
  const have = parseVersion(engineVersion);
  const min = parseVersion(need);
  if (have === null || min === null) return null;
  const release = { major: have.major, minor: have.minor, patch: have.patch };
  return compareVersions(release, min) < 0 ? need : null;
}

export function engineHas(feature: EngineFeature, engineVersion: string | undefined): boolean {
  return parseVersion(engineVersion) !== null && newerEngineNeeded(feature, engineVersion) === null;
}

// An older engine's lem update refuses every release from v0.1.4 on (their manifest's newer
// format): it needs the installer again.
export const LEM_UPDATE_SINCE = 'v0.1.4';

export type EngineUpdateWay =
  { by: 'lem-update'; command: 'lem update' } | { by: 'installer'; command: string | null };

export function engineUpdateWay(
  engineVersion: string | undefined,
  installCommand: string | null,
): EngineUpdateWay {
  const have = parseVersion(engineVersion);
  const min = parseVersion(LEM_UPDATE_SINCE);
  if (have !== null && min !== null) {
    const release = { major: have.major, minor: have.minor, patch: have.patch };
    if (compareVersions(release, min) >= 0) return { by: 'lem-update', command: 'lem update' };
  }
  return { by: 'installer', command: installCommand };
}

export function engineUpdateSentence(
  alias: string,
  engineVersion: string | undefined,
  installCommand: string | null,
): string {
  const way = engineUpdateWay(engineVersion, installCommand);
  if (way.by === 'lem-update') return `Run lem update on ${alias}.`;
  return way.command !== null
    ? `Run the Lem installer on ${alias}: ${way.command}`
    : `Run the Lem installer again on ${alias}.`;
}
