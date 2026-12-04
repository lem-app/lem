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
 * A machine's engine version against the latest release (ADR-0005
 * implementation notes, T). Display only: an engine is updated by its owner
 * on the machine (lem update, or the installer before v0.1.4:
 * engine-features.ts, engineUpdateWay), never by Lem (ADR-0005 §8.5).
 *
 * A release version is X.Y.Z, or X.Y.Z-rc.N for a pre-release
 * (scripts/release/package.sh). The engine's hello says it as "lem-X.Y.Z",
 * the control plane's latest_engine_version as "vX.Y.Z". Anything else
 * (lem-dev, a commit, empty, absent) does not parse, and a comparison with
 * it is "unknown", never "behind".
 */

export interface Version {
  major: number;
  minor: number;
  patch: number;
  /** The N of -rc.N; absent for a release. */
  rc?: number;
}

const VERSION_RE =
  /^(?:lem-|v)?(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(?:-rc\.([1-9][0-9]{0,8}))?$/;

/** The release version `s` names, or null if it names none. */
export function parseVersion(s: string | undefined): Version | null {
  const m = s === undefined ? null : VERSION_RE.exec(s);
  if (m === null) return null;
  const v: Version = { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
  if (m[4] !== undefined) v.rc = Number(m[4]);
  return v;
}

/** Negative if a is older than b, 0 if the same, positive if newer
 * (SemVer: a pre-release is older than its release). */
export function compareVersions(a: Version, b: Version): number {
  return (
    a.major - b.major ||
    a.minor - b.minor ||
    a.patch - b.patch ||
    (a.rc ?? Number.MAX_SAFE_INTEGER) - (b.rc ?? Number.MAX_SAFE_INTEGER)
  );
}

/** vX.Y.Z, or vX.Y.Z-rc.N. */
export function formatVersion(v: Version): string {
  return `v${v.major}.${v.minor}.${v.patch}${v.rc !== undefined ? `-rc.${v.rc}` : ''}`;
}

export type EngineStanding = 'current' | 'behind' | 'unknown';

/** "behind" only when both parse and the engine's is strictly older;
 * "unknown" when either does not parse. */
export function engineStanding(engine: string | undefined, latest: string | undefined): EngineStanding {
  const a = parseVersion(engine);
  const l = parseVersion(latest);
  if (a === null || l === null) return 'unknown';
  return compareVersions(a, l) < 0 ? 'behind' : 'current';
}

/** How an engine version is shown: vX.Y.Z when it parses, the engine's own
 * text otherwise (rendered as text), null when there is none. */
export function engineVersionText(engine: string | undefined): string | null {
  if (engine === undefined || engine === '') return null;
  const v = parseVersion(engine);
  return v === null ? engine : formatVersion(v);
}
