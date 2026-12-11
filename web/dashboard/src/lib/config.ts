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
 * cp_origin is this page's own origin; the origin suffix, its port, the
 * runtime build and the sign-in choices (ADR-0007 §3.1) are spliced into
 * index.html by the control plane. Nothing is derived from a hostname's
 * first dot.
 */
export interface DashboardConfig {
  cpOrigin: string;
  originSuffix: string;
  originPort: string;
  build: string;
  providers: Provider[];
  /** The command that adds a machine to this control plane, as the CP
   * gives it; null if it gave none. */
  installCommand: string | null;
  /** The landing site the sign-in page links to (logo, Terms, Privacy
   * Policy): an https origin on the hosted service, null on a self-hosted
   * control plane. */
  site: string | null;
  /** A staging deployment (docs/operations/staging.md): the sign-in page
   * and the top bar say "Staging". */
  staging: boolean;
}

/** A sign-in choice: the issuer's slug (its /auth/login?issuer=) and name. */
export interface Provider {
  slug: string;
  name: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const NAME_RE = /^[\x20-\x7e]{1,64}$/;

/** The spliced provider list; throws unless it is one or more valid entries. */
export function parseProviders(raw: string): Provider[] {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error('lem-providers is not configured');
  }
  if (!Array.isArray(v) || v.length === 0 || v.length > 16) throw new Error('lem-providers is invalid');
  return v.map((p: unknown) => {
    if (typeof p !== 'object' || p === null) throw new Error('lem-providers is invalid');
    const { slug, name } = p as Record<string, unknown>;
    if (Object.keys(p).length !== 2 || typeof slug !== 'string' || !SLUG_RE.test(slug))
      throw new Error('lem-providers is invalid');
    if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error('lem-providers is invalid');
    return { slug, name };
  });
}

// The bootstrap piped to sh, optionally with --cp and an https origin.
const INSTALL_RE = /^curl -fsSL https:\/\/[!-~]+ \| sh(?: -s -- --cp https:\/\/[!-~]+)?$/;

/** The spliced install command, or null if it is absent or malformed. */
export function parseInstallCommand(raw: string): string | null {
  return raw.length <= 512 && INSTALL_RE.test(raw) ? raw : null;
}

// An https origin: a DNS name, no port, path, query or credentials.
const SITE_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The spliced landing site, or null if it is absent or not an https origin. */
export function parseSite(raw: string): string | null {
  return raw.length <= 256 && SITE_RE.test(raw) ? raw : null;
}

// What a staging deployment runs: its commit, its image and when it started
// (serve.StagingMeta). Empty everywhere else.
const STAGING_RE =
  /^(?:[0-9a-f]{40}|unknown) (?:sha256:[0-9a-f]{64}|unknown) \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

/** Whether the spliced lem-staging value marks a staging deployment. */
export function parseStaging(raw: string): boolean {
  return STAGING_RE.test(raw);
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
  const providers = parseProviders(meta(doc, 'lem-providers'));
  const installCommand = parseInstallCommand(meta(doc, 'lem-install'));
  const site = parseSite(meta(doc, 'lem-site'));
  const staging = parseStaging(meta(doc, 'lem-staging'));
  return { cpOrigin: origin, originSuffix, originPort, build, providers, installCommand, site, staging };
}
