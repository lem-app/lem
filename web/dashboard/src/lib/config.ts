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
 * What the dashboard needs to know about the deployment (ADR-0003 §8.4):
 * cp_origin is this page's own origin; the origin suffix, its port and the
 * runtime build are spliced into index.html by the control plane. Nothing
 * is derived from a hostname's first dot.
 */
export interface DashboardConfig {
  cpOrigin: string;
  originSuffix: string;
  originPort: string;
  build: string;
}

const SUFFIX_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function meta(doc: Document, name: string): string {
  return doc.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? '';
}

/** Reads the spliced values; throws if they were not spliced. */
export function readConfig(doc: Document = document, origin: string = location.origin): DashboardConfig {
  const originSuffix = meta(doc, 'lem-origin-suffix');
  const originPort = meta(doc, 'lem-origin-port');
  const build = meta(doc, 'lem-build');
  if (!SUFFIX_RE.test(originSuffix)) throw new Error('lem-origin-suffix is not configured');
  if (originPort !== '' && !/^[1-9][0-9]{0,4}$/.test(originPort))
    throw new Error('lem-origin-port is invalid');
  if (!/^[0-9a-f]{12}$/.test(build)) throw new Error('lem-build is not configured');
  return { cpOrigin: origin, originSuffix, originPort, build };
}
