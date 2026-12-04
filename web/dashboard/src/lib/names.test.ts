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
import { app, machine, terminal } from '@/test-utils';
import { LABEL_MAX_BYTES, isTaken, nameTaken, nameTooLong, namesOn, nextName } from './names';

const bytes = (s: string) => new TextEncoder().encode(s).length;

describe('nextName', () => {
  it('the base itself while it is free', () => {
    expect(nextName('shell', [])).toBe('shell');
    expect(nextName('shell', ['build', 'shell 2'])).toBe('shell');
  });

  it('else the lowest free number from 2', () => {
    expect(nextName('shell', ['shell'])).toBe('shell 2');
    expect(nextName('shell', ['shell', 'shell 2', 'shell 4'])).toBe('shell 3');
    expect(nextName('shell', ['shell', 'shell 3'])).toBe('shell 2');
  });

  it('drops a trailing number from the base', () => {
    expect(nextName('shell 3', ['shell', 'shell 2', 'shell 3'])).toBe('shell 4');
    expect(nextName('shell 3', ['shell 3'])).toBe('shell');
    expect(nextName('build  12 ', ['build'])).toBe('build 2');
    // Only a number after a space is one: these are names.
    expect(nextName('v8', ['v8'])).toBe('v8 2');
    expect(nextName('42', ['42'])).toBe('42 2');
  });

  it('compares trimmed and case-insensitively', () => {
    expect(nextName('Shell', [' shell '])).toBe('Shell 2');
    expect(nextName(' shell ', ['SHELL', 'Shell 2'])).toBe('shell 3');
  });

  it('never past 64 bytes: a long base is shortened to fit its number', () => {
    const ascii = 'x'.repeat(64);
    expect(nextName(ascii, [])).toBe(ascii);
    const second = nextName(ascii, [ascii]);
    expect(second).toBe(`${'x'.repeat(62)} 2`);
    expect(bytes(second)).toBe(LABEL_MAX_BYTES);
    const many = Array.from({ length: 9 }, (_, i) => (i === 0 ? ascii : `${'x'.repeat(62)} ${i + 1}`));
    expect(nextName(ascii, many)).toBe(`${'x'.repeat(61)} 10`);
  });

  it('shortens multi-byte text on a code point, never inside one', () => {
    // 21 × 3 bytes = 63, then one 4-byte emoji: 67 bytes, more than a label holds.
    const long = `${'終'.repeat(21)}🐚`;
    const name = nextName(long, []);
    expect(bytes(name)).toBeLessThanOrEqual(LABEL_MAX_BYTES);
    expect(name).toBe('終'.repeat(21));
    // 64 bytes, taken: " 2" leaves 62, so the emoji (60 + 4) goes.
    const full = `${'終'.repeat(20)}🐚`;
    const second = nextName(full, [full]);
    expect(second).toBe(`${'終'.repeat(20)} 2`);
    expect(bytes(second)).toBeLessThanOrEqual(LABEL_MAX_BYTES);
    // A surrogate pair is never split: 15 emoji (60 bytes), not 15 and a half.
    const emoji = '🐚'.repeat(16);
    const cut = nextName(emoji, [emoji]);
    expect(cut).toBe(`${'🐚'.repeat(15)} 2`);
    expect(bytes(cut)).toBe(62);
  });

  it('drops spaces left at the cut', () => {
    const base = `${'a'.repeat(61)} bcd`; // 65 bytes; the cut at 62 ends in a space
    expect(nextName(base, [nextName(base, [])])).toBe(`${'a'.repeat(61)} 2`);
  });
});

describe('isTaken and nameTaken', () => {
  it('match trimmed and case-insensitively', () => {
    expect(isTaken(' Shell ', ['shell'])).toBe(true);
    expect(isTaken('shell', ['shell 2'])).toBe(false);
  });

  it('says what is taken and what to try instead', () => {
    expect(nameTaken('terminal', 'shell', ['shell'])).toBe(
      'This machine already has a terminal named shell. Try shell 2.',
    );
    expect(nameTaken('app', ' Grafana ', ['grafana', 'Grafana 2'])).toBe(
      'This machine already has an app named Grafana. Try Grafana 3.',
    );
    expect(nameTaken('terminal', 'shell', ['build'])).toBeNull();
    expect(nameTaken('terminal', '  ', [''])).toBeNull();
  });
});

describe('namesOn', () => {
  it("one machine's names of one kind, whatever their state", () => {
    const A = machine('m_a', 'alpha');
    const B = machine('m_b', 'beta', { online: false });
    const inv = {
      terminals: [
        { machine: A, item: terminal('t1', 'shell') },
        { machine: A, item: terminal('t2', 'shell 2', { state: 'exited' }) },
        { machine: B, item: terminal('t3', 'other') },
      ],
      apps: [{ machine: A, item: app('a1', 'web', 80) }],
    };
    expect(namesOn(inv, 'm_a', 'terminal')).toEqual(['shell', 'shell 2']);
    expect(namesOn(inv, 'm_a', 'app')).toEqual(['web']);
    expect(namesOn(inv, 'm_b', 'terminal')).toEqual(['other']);
    expect(namesOn(inv, 'm_x', 'terminal')).toEqual([]);
  });
});

describe('nameTooLong', () => {
  it('counts UTF-8 bytes of the trimmed name, not UTF-16 units', () => {
    expect(nameTooLong('a'.repeat(64))).toBeNull();
    expect(nameTooLong(`  ${'a'.repeat(64)}  `)).toBeNull();
    // 22 code units, 66 bytes: under the field's maxLength, over the wire's label.
    expect('€'.repeat(22).length).toBe(22);
    expect(nameTooLong('€'.repeat(22))).toBe(
      'This name is too long: names can be at most 64 bytes, and some characters take several.',
    );
    expect(nameTooLong('€'.repeat(21))).toBeNull();
    // An emoji is two UTF-16 units and four bytes.
    expect(nameTooLong('😀'.repeat(16))).toBeNull();
    expect(nameTooLong('😀'.repeat(17))).not.toBeNull();
  });
});
