// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import { encodeOperation } from '@/api/wire';
import { terminalCreate } from '@/api/operations';
import { agentOf, firstMessage, folderError, messageTooLong } from './new-session';

const onTheWire = (cwd: string) => encodeOperation(terminalCreate('m_1', 'claude', 80, 24, cwd), 1);

describe('a folder', () => {
  it.each(['/', '/srv/$(id)', '/srv/`id`', '/srv/a b', '/srv/-rf', "/srv/it's", '/srv/é', '/srv/a|b&c'])(
    '%s is taken as it is written, as the wire takes it',
    (path) => {
      expect(folderError(path)).toBeNull();
      expect(new TextDecoder().decode(onTheWire(path))).toContain(JSON.stringify({ cwd: path }).slice(1, -1));
    },
  );

  it.each([
    '',
    '-rf',
    '--resume',
    '~',
    '$(id)',
    'srv',
    '/a;id',
    '/a\nid',
    '/a\rid',
    '/a\x1b[201~',
    '/a#b',
    '/a\u202eb',
    `/${'a'.repeat(4096)}`,
  ])('%j is refused here, as the wire refuses it', (path) => {
    expect(folderError(path)).not.toBeNull();
    expect(() => onTheWire(path)).toThrow();
  });
});

describe('a first message', () => {
  it('has its lines and none of the control characters', () => {
    expect(firstMessage(' a\r\nb\rc\td\x1b[201~\x03\x00\u009b\ud800 ')).toBe('a\nb\nc\td[201~');
    expect(firstMessage('\n \x07')).toBe('');
    expect(messageTooLong('a'.repeat(32_768))).toBeNull();
    expect(messageTooLong('é'.repeat(16_385))).not.toBeNull();
  });
});

describe('the agent', () => {
  it('is the one chosen, else the one last used, else Claude Code, of those that are there', () => {
    expect(agentOf(['claude-code', 'opencode'], 'opencode', 'claude-code')).toBe('opencode');
    expect(agentOf(['claude-code', 'opencode'], null, 'opencode')).toBe('opencode');
    expect(agentOf(['opencode', 'claude-code'], null, null)).toBe('claude-code');
    expect(agentOf(['claude-code'], 'opencode', 'opencode')).toBe('claude-code');
    expect(agentOf(['opencode'], 'claude-code', 'bash')).toBe('opencode');
  });
});
