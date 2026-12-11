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

import { describe, expect, it } from 'vitest';
import { signInUrl } from '@/api/client';
import { parseInstallCommand, parseProviders, parseSite, parseStaging, readConfig } from './config';

function page(providers: string): Document {
  const doc = document.implementation.createHTMLDocument('t');
  for (const [name, content] of [
    ['lem-origin-suffix', 'u.lem.test'],
    ['lem-origin-port', ''],
    ['lem-build', '0123456789ab'],
    ['lem-providers', providers],
  ]) {
    const m = doc.createElement('meta');
    m.setAttribute('name', name ?? '');
    m.setAttribute('content', content ?? '');
    doc.head.appendChild(m);
  }
  return doc;
}

describe('the spliced sign-in choices (ADR-0007 §3.1)', () => {
  it('are read in order, one button each, with the issuer in the sign-in link', () => {
    const cfg = readConfig(
      page('[{"slug":"google","name":"Google"},{"slug":"github","name":"GitHub \\"fake\\" <x>"}]'),
      'https://app.lem.test',
    );
    expect(cfg.providers).toEqual([
      { slug: 'google', name: 'Google' },
      { slug: 'github', name: 'GitHub "fake" <x>' },
    ]);
    expect(signInUrl('/machines', 'github')).toBe('/auth/login?issuer=github&return_to=%2Fmachines');
    expect(signInUrl('//evil.test', 'google')).toBe('/auth/login?issuer=google&return_to=%2F');
  });

  it('refuse anything but a list of one or more {slug, name}', () => {
    for (const bad of [
      '__LEM_PROVIDERS__',
      '[]',
      '{}',
      '[{"slug":"Google","name":"G"}]',
      '[{"slug":"g","name":""}]',
      '[{"slug":"g","name":"G","url":"https://evil.test"}]',
      '[{"slug":"g/../x","name":"G"}]',
      '["g"]',
    ]) {
      expect(() => parseProviders(bad), bad).toThrow();
    }
  });
});

describe('the spliced install command', () => {
  it('is the bootstrap piped to sh, with --cp for a self-hosted control plane', () => {
    for (const ok of [
      'curl -fsSL https://lem.gg/install.sh | sh',
      'curl -fsSL https://lem.gg/install.sh | sh -s -- --cp https://lem.example',
    ]) {
      expect(parseInstallCommand(ok), ok).toBe(ok);
    }
  });

  it('is absent when not spliced or not that shape', () => {
    for (const bad of [
      '',
      '__LEM_INSTALL__',
      'curl -fsSL http://lem.gg/install.sh | sh',
      'curl -fsSL https://lem.gg/install.sh | sh; rm -rf ~',
      'curl -fsSL https://lem.gg/install.sh | sh -s -- --cp https://a.example extra',
      'curl -fsSL https://lem.gg/install.sh | sudo sh',
    ]) {
      expect(parseInstallCommand(bad), bad).toBeNull();
    }
    expect(readConfig(page('[{"slug":"g","name":"G"}]'), 'https://app.lem.test').installCommand).toBeNull();
  });
});

describe('the spliced landing site', () => {
  it('is an https origin, on the hosted service', () => {
    expect(parseSite('https://lem.gg')).toBe('https://lem.gg');
    const doc = page('[{"slug":"g","name":"G"}]');
    const m = doc.createElement('meta');
    m.setAttribute('name', 'lem-site');
    m.setAttribute('content', 'https://lem.gg');
    doc.head.appendChild(m);
    expect(readConfig(doc, 'https://app.lem.gg').site).toBe('https://lem.gg');
  });

  it('is absent when empty (self-hosted), not spliced or not an https origin', () => {
    for (const bad of [
      '',
      '__LEM_SITE__',
      'http://lem.gg',
      'https://lem.gg/',
      'https://lem.gg/terms/',
      'https://lem.gg:8443',
      'https://user@lem.gg',
      'https://lem.gg?x=1',
      'https://lem.gg#x',
      'javascript:alert(1)',
      'https://LEM.GG',
      'https://lem',
    ]) {
      expect(parseSite(bad), bad).toBeNull();
    }
    expect(readConfig(page('[{"slug":"g","name":"G"}]'), 'https://app.lem.test').site).toBeNull();
  });
});

describe('the spliced staging mark', () => {
  const commit = 'a'.repeat(40);
  const image = `sha256:${'b'.repeat(64)}`;

  it('is set by what a staging deployment runs', () => {
    expect(parseStaging(`${commit} ${image} 2026-12-09T10:00:00Z`)).toBe(true);
    expect(parseStaging('unknown unknown 2026-12-09T10:00:00Z')).toBe(true);
    const doc = page('[{"slug":"g","name":"G"}]');
    const m = doc.createElement('meta');
    m.setAttribute('name', 'lem-staging');
    m.setAttribute('content', `${commit} ${image} 2026-12-09T10:00:00Z`);
    doc.head.appendChild(m);
    expect(readConfig(doc, 'https://staging.lem.test').staging).toBe(true);
  });

  it('is off when empty (production), not spliced or malformed', () => {
    for (const bad of [
      '',
      '__LEM_STAGING__',
      'on',
      `${commit} ${image}`,
      `${commit.toUpperCase()} ${image} 2026-12-09T10:00:00Z`,
      ` ${commit} ${image} 2026-12-09T10:00:00Z`,
    ]) {
      expect(parseStaging(bad), bad).toBe(false);
    }
    expect(readConfig(page('[{"slug":"g","name":"G"}]'), 'https://app.lem.test').staging).toBe(false);
  });
});
