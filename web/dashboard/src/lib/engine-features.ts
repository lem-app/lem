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
  /** Sharing a terminal with another user: control version 2, the guest
   * permit and the engine's share list (ADR-0010 §6; Sharing 2B, after
   * v0.1.6). An older engine refuses share.grant: the CP answers
   * engine_outdated when the owner gives access. */
  sharing: 'v0.1.7',
  /** Connect an app's list of the ports the machine could serve: operation
   * app.discover, on control version 3 (ADR-0004 §4.4). An older engine,
   * or a session without version 3, is refused by the CP as
   * engine_outdated, and the dialog shows the port field alone. */
  appDiscovery: 'v0.1.8',
  /** Sharing an app with another user: control version 4 (ADR-0013 §10.1),
   * the first release after v0.1.8. An older engine's session stays below
   * 4: the CP answers engine_outdated when the share is given, and the
   * share waits. */
  appSharing: 'v0.1.9',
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

/** The first engine release whose `lem update` updates it to a newer one.
 * An older engine's lem update refuses every release from v0.1.4 on (their
 * manifest's newer format, ADR-0005 §6.9): it is updated by running the
 * installer again. */
export const LEM_UPDATE_SINCE = 'v0.1.4';

/** How the owner updates an engine: `lem update` on the machine, or the
 * installer, whose `command` is the dashboard's install line (null when
 * none is configured). */
export type EngineUpdateWay =
  | { by: 'lem-update'; command: 'lem update' }
  | { by: 'installer'; command: string | null };

/** `lem update` for an engine from v0.1.4 on (a release candidate of it
 * included); the installer for an older one and for one whose version
 * cannot tell, since the installer updates every version. */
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

/** engineUpdateWay as one sentence for a hint: "Run lem update on alpha.",
 * "Run the Lem installer on alpha: <install line>", or, when no install
 * line is configured, "Run the Lem installer again on alpha." */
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
