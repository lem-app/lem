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

// The core in this host names the one resource this tab can ever frame; checked again against the
// tab session.

import { labelOrigin } from '@lem/runtime/lem-label.js';

export interface TabConfig {
  cpOrigin: string;
  suffix: string;
  port: string;
  build: string;
  origin: string;
  core: string;
  label: string;
}

const SUFFIX_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function meta(doc: Document, name: string): string {
  return doc.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? '';
}

function httpsOrigin(s: string): string | null {
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && u.origin === s ? s : null;
  } catch {
    return null;
  }
}

export function readTabConfig(
  doc: Document = document,
  loc: Pick<Location, 'protocol' | 'hostname' | 'port' | 'origin'> = location,
): TabConfig {
  const cpOrigin = httpsOrigin(meta(doc, 'lem-cp-origin'));
  const suffix = meta(doc, 'lem-origin-suffix');
  const port = meta(doc, 'lem-origin-port');
  const build = meta(doc, 'lem-build');
  if (cpOrigin === null) throw new Error('lem-cp-origin is not configured');
  if (!SUFFIX_RE.test(suffix)) throw new Error('lem-origin-suffix is not configured');
  if (port !== '' && !/^[1-9][0-9]{0,4}$/.test(port)) throw new Error('lem-origin-port is invalid');
  if (!/^[0-9a-f]{12}$/.test(build)) throw new Error('lem-build is not configured');
  const dot = loc.hostname.indexOf('.');
  const label = loc.hostname.slice(0, dot);
  if (
    loc.protocol !== 'https:' ||
    loc.port !== port ||
    dot < 0 ||
    loc.hostname.slice(dot + 1) !== suffix ||
    !/^t[a-z2-7]{20}$/.test(label)
  )
    throw new Error('not a tab host');
  // This page's origin must be exactly the one labelOrigin builds.
  const origin = labelOrigin('t', label.slice(1), suffix, port);
  if (origin !== loc.origin) throw new Error('not a tab host');
  return { cpOrigin, suffix, port, build, origin, core: label.slice(1), label };
}
