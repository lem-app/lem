// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { compareVersions, parseVersion } from '@/lib/engine-version';

export const ENGINE_FEATURES = {
  touchScrollback: 'v0.1.4',
  rename: 'v0.1.4',
  sharing: 'v0.1.7',
  appDiscovery: 'v0.1.8',
  appSharing: 'v0.1.9',
  // machine.update: the dashboard asks the machine to update itself.
  selfUpdate: 'v0.2.2',
  // The stream of a machine's live agent sessions.
  sessions: 'v0.3.0',
  // The permit for that stream alone, with which no terminal of the machine is open.
  sessionsPermit: 'v0.3.2',
  // The owner's signed list of machines, and the services they give each other.
  network: 'v0.3.4',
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

// An older engine's lem update refuses every release from the first without tmux on: its
// manifest's format is newer (lem-release v3) than the one that lem reads, as v0.1.4's was for
// the engines before it. Those engines need the installer again. Unlike a feature, a release
// candidate counts: v0.2.0-rc.1 still kept the tmux unit.
export const LEM_UPDATE_SINCE = 'v0.2.0-rc.2';

export type EngineUpdateWay =
  { by: 'lem-update'; command: 'lem update' } | { by: 'installer'; command: string | null };

export function engineUpdateWay(
  engineVersion: string | undefined,
  installCommand: string | null,
): EngineUpdateWay {
  const have = parseVersion(engineVersion);
  const min = parseVersion(LEM_UPDATE_SINCE);
  if (have !== null && min !== null && compareVersions(have, min) >= 0) {
    return { by: 'lem-update', command: 'lem update' };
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
