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
import { ENGINE_FEATURES, newerEngineNeeded } from './engine-features';
import { engineStanding, engineVersionText, parseVersion } from './engine-version';

describe('parseVersion', () => {
  it("reads the engine's, the control plane's and a bare form, and pre-releases", () => {
    expect(parseVersion('lem-0.1.3')).toEqual({ major: 0, minor: 1, patch: 3 });
    expect(parseVersion('v0.1.4')).toEqual({ major: 0, minor: 1, patch: 4 });
    expect(parseVersion('1.20.300')).toEqual({ major: 1, minor: 20, patch: 300 });
    expect(parseVersion('lem-0.1.4-rc.2')).toEqual({ major: 0, minor: 1, patch: 4, rc: 2 });
  });

  it('refuses whatever is not a release version', () => {
    for (const s of [
      undefined,
      '',
      'lem-dev',
      'dev',
      'test-engine',
      'fakehost',
      '3049d06',
      '3049d06aa1b2c3d4e5f60718293a4b5c6d7e8f90',
      'v0.1',
      'v0.1.3.4',
      'v01.1.3',
      'lem-v0.1.3',
      'V0.1.3',
      ' v0.1.3',
      'v0.1.3 ',
      'v0.1.3-beta.1',
      'v0.1.3-rc.0',
      'v0.1.3+build',
      'v1234567890.0.0',
    ])
      expect(parseVersion(s), String(s)).toBeNull();
  });
});

describe('engineStanding', () => {
  it('released against released: behind only when strictly lower', () => {
    expect(engineStanding('lem-0.1.3', 'v0.1.4')).toBe('behind');
    expect(engineStanding('lem-0.1.9', 'v0.2.0')).toBe('behind');
    expect(engineStanding('lem-0.9.9', 'v1.0.0')).toBe('behind');
    expect(engineStanding('lem-0.1.10', 'v0.1.9')).toBe('current');
    expect(engineStanding('lem-0.1.4', 'v0.1.4')).toBe('current');
    expect(engineStanding('lem-0.1.5', 'v0.1.4')).toBe('current');
  });

  it('a pre-release is older than its release, newer than the one before', () => {
    expect(engineStanding('lem-0.1.4-rc.1', 'v0.1.4')).toBe('behind');
    expect(engineStanding('lem-0.1.4-rc.1', 'v0.1.3')).toBe('current');
    expect(engineStanding('lem-0.1.4-rc.1', 'v0.1.4-rc.2')).toBe('behind');
  });

  it('a development build, a commit, empty or absent: unknown, never behind', () => {
    for (const engine of ['lem-dev', '3049d06', '', undefined, 'test-engine'])
      expect(engineStanding(engine, 'v0.1.4'), String(engine)).toBe('unknown');
    // The control plane names no release (a development build).
    expect(engineStanding('lem-0.1.3', undefined)).toBe('unknown');
    expect(engineStanding('lem-0.1.3', 'dev')).toBe('unknown');
  });
});

describe('engineVersionText', () => {
  it('a release as vX.Y.Z, anything else as the engine said it, nothing when absent', () => {
    expect(engineVersionText('lem-0.1.3')).toBe('v0.1.3');
    expect(engineVersionText('lem-0.1.4-rc.1')).toBe('v0.1.4-rc.1');
    expect(engineVersionText('lem-dev')).toBe('lem-dev');
    expect(engineVersionText('<b>x</b>')).toBe('<b>x</b>');
    expect(engineVersionText('')).toBeNull();
    expect(engineVersionText(undefined)).toBeNull();
  });
});

describe('newerEngineNeeded', () => {
  it('touch scrollback at the prompt needs v0.1.4', () => {
    expect(ENGINE_FEATURES.touchScrollback).toBe('v0.1.4');
    expect(newerEngineNeeded('touchScrollback', 'lem-0.1.3')).toBe('v0.1.4');
    expect(newerEngineNeeded('touchScrollback', 'lem-0.0.9')).toBe('v0.1.4');
  });

  it('no hint for an engine that has it, or whose version cannot tell', () => {
    for (const engine of ['lem-0.1.4', 'lem-0.1.4-rc.1', 'lem-0.2.0', 'lem-dev', '', undefined, '3049d06'])
      expect(newerEngineNeeded('touchScrollback', engine), String(engine)).toBeNull();
  });
});
