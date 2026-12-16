// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An engine's lem update refuses a manifest format newer than its own: v0.1.3's refused v0.1.4's
// (lem-release v2), and v0.1.11's and v0.2.0-rc.1's refuse the releases without tmux (v3), so
// those engines update by the installer.

import { describe, expect, it } from 'vitest';
import { engineUpdateSentence, engineUpdateWay } from '@/lib/engine-features';

const INSTALL = 'curl -fsSL https://lem.gg/install.sh | sh';

describe('engineUpdateWay', () => {
  it('lem update from v0.2.0-rc.2 on', () => {
    for (const v of ['lem-0.2.0-rc.2', 'lem-0.2.0-rc.10', 'lem-0.2.0', 'lem-0.2.1', 'lem-1.0.0', 'v0.2.0']) {
      expect(engineUpdateWay(v, INSTALL), v).toEqual({ by: 'lem-update', command: 'lem update' });
    }
  });

  it('the installer, with the configured install line, before v0.2.0-rc.2: every engine with tmux', () => {
    const kept = [
      'lem-0.2.0-rc.1',
      'lem-0.1.11',
      'lem-0.1.4',
      'lem-0.1.3',
      'lem-0.1.3-rc.2',
      'lem-0.1.0',
      'lem-0.0.9',
    ];
    for (const v of kept) {
      expect(engineUpdateWay(v, INSTALL), v).toEqual({ by: 'installer', command: INSTALL });
    }
  });

  it('the installer when the version cannot tell: the installer updates every version', () => {
    for (const v of [undefined, '', 'lem-dev', 'abc123', 'lem-0.1']) {
      expect(engineUpdateWay(v, INSTALL), String(v)).toEqual({ by: 'installer', command: INSTALL });
    }
  });

  it('no install line configured: the installer, without a command', () => {
    expect(engineUpdateWay('lem-0.1.3', null)).toEqual({ by: 'installer', command: null });
    expect(engineUpdateWay('lem-0.1.11', null)).toEqual({ by: 'installer', command: null });
    expect(engineUpdateWay('lem-0.2.0', null)).toEqual({ by: 'lem-update', command: 'lem update' });
  });
});

describe('engineUpdateSentence', () => {
  it('never says lem update to an engine that kept tmux', () => {
    for (const v of ['lem-0.2.0-rc.1', 'lem-0.1.11', 'lem-0.1.3', 'lem-0.1.0', undefined, 'lem-dev']) {
      for (const cmd of [INSTALL, null]) {
        expect(engineUpdateSentence('alpha', v, cmd)).not.toContain('lem update');
      }
    }
  });
});
