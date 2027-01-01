// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, it } from 'vitest';
import { connectCommand, freeTyped, isTyped, typedMachine, typedPair } from './typed-names';

it.each([
  ['Dev Box!', 'dev-box'],
  ['--Ünï  code--', 'n-code'],
  ['日本', 'machine'],
  ['a'.repeat(40), 'a'.repeat(31)],
  [`${'a'.repeat(30)} b`, 'a'.repeat(30)],
])('a machine named %s is typed %s', (alias, typed) => {
  expect(typedMachine(alias)).toBe(typed);
  expect(isTyped(typed)).toBe(true);
});

it('a name that is taken gets a number, and never more than there is room for', () => {
  const taken = new Set(['ssh', 'ssh-2', 'a'.repeat(31)]);
  expect(freeTyped('ssh', (n) => taken.has(n))).toBe('ssh-3');
  expect(freeTyped('a'.repeat(31), (n) => taken.has(n))).toBe(`${'a'.repeat(29)}-2`);
});

it('nothing but two names that can be typed makes a command', () => {
  const pair = typedPair('devbox/postgres');
  expect(pair && connectCommand(pair)).toBe('lem connect postgres devbox');
  for (const bad of [
    'devbox',
    'devbox/',
    'a/b/c',
    'devbox/$(id)',
    'devbox/-x',
    'Devbox/ssh',
    `devbox/${'a'.repeat(32)}`,
    '',
    null,
    undefined,
  ])
    expect(typedPair(bad)).toBeNull();
});
