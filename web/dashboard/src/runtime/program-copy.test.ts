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

import { beforeEach, describe, expect, it } from 'vitest';
import { forgetWorkspaces, railKey } from './persist';
import { ProgramCopy, copyKey } from './program-copy';

const pane = (machineId: string) => ({ machineId });

describe('program copy', () => {
  beforeEach(() => localStorage.clear());

  it('asks until allowed, per user and machine, in this browser', () => {
    const c = new ProgramCopy(localStorage, 'u_1');
    expect(c.allowed('m_a')).toBe(false);
    const p = pane('m_a');
    c.ask(p);
    expect(c.asking(p)).toBe(true);
    c.allow('m_a');
    expect(c.asking(p)).toBe(false);
    expect(c.allowed('m_a')).toBe(true);
    expect(localStorage.getItem(copyKey('u_1', 'm_a'))).toBe('allow');
    expect(new ProgramCopy(localStorage, 'u_1').allowed('m_a')).toBe(true);
    expect(new ProgramCopy(localStorage, 'u_2').allowed('m_a')).toBe(false);
    expect(c.allowed('m_b')).toBe(false);
    c.set('m_a', 'ask');
    expect(c.allowed('m_a')).toBe(false);
    expect(localStorage.getItem(copyKey('u_1', 'm_a'))).toBe('asked');
    c.close();
  });

  it('the setting shows once a frame here has asked for the machine, in this browser', () => {
    const c = new ProgramCopy(localStorage, 'u_1');
    expect(c.known('m_a')).toBe(false);
    c.ask(pane('m_a'));
    expect(c.known('m_a')).toBe(true);
    expect(c.allowed('m_a')).toBe(false);
    expect(c.known('m_b')).toBe(false);
    expect(new ProgramCopy(localStorage, 'u_1').known('m_a')).toBe(true);
    expect(new ProgramCopy(localStorage, 'u_2').known('m_a')).toBe(false);
    c.set('m_b', 'allow');
    expect(c.known('m_b')).toBe(true);
    const bare = new ProgramCopy(null, 'u_1');
    expect(bare.known('m_a')).toBe(false);
    bare.ask(pane('m_a'));
    expect(bare.known('m_a')).toBe(true);
    expect(bare.allowed('m_a')).toBe(false);
    c.close();
    bare.close();
  });

  it('the setting shows once an engine of the machine says it carries copies, at Ask first', () => {
    const c = new ProgramCopy(localStorage, 'u_1');
    const seen: (string | null)[] = [];
    c.subscribe((m) => seen.push(m));
    c.supported('m_a');
    expect(c.known('m_a')).toBe(true);
    expect(c.mode('m_a')).toBe('ask');
    expect(seen).toEqual(['m_a']);
    // Nothing kept: the workspace stores only what the user chose (or a
    // question asked); another page learns it from its own SYN reply.
    expect(localStorage.getItem(copyKey('u_1', 'm_a'))).toBeNull();
    expect(new ProgramCopy(localStorage, 'u_1').known('m_a')).toBe(false);
    // A mode already set is kept.
    c.set('m_b', 'off');
    c.supported('m_b');
    expect(c.mode('m_b')).toBe('off');
    c.close();
  });

  it('[secure] Off: kept per user and machine; a frame asking gets no question, only no', () => {
    const c = new ProgramCopy(localStorage, 'u_1');
    const told: (string | null)[] = [];
    c.onDecision((m) => told.push(m));
    c.set('m_a', 'off');
    expect(localStorage.getItem(copyKey('u_1', 'm_a'))).toBe('off');
    expect(c.off('m_a')).toBe(true);
    expect(c.allowed('m_a')).toBe(false);
    expect(new ProgramCopy(localStorage, 'u_1').off('m_a')).toBe(true);
    expect(new ProgramCopy(localStorage, 'u_2').off('m_a')).toBe(false);
    const p = pane('m_a');
    c.ask(p);
    expect(c.asking(p)).toBe(false);
    expect(c.off('m_a')).toBe(true);
    expect(told).toEqual(['m_a', 'm_a']);
    c.set('m_a', 'ask');
    expect(c.off('m_a')).toBe(false);
    c.close();
  });

  it('Not now: no question for that machine again in this page; the next page asks', () => {
    const c = new ProgramCopy(localStorage, 'u_1');
    const seen: (string | null)[] = [];
    c.subscribe((m) => seen.push(m));
    const p = pane('m_a');
    c.ask(p);
    c.notNow('m_a');
    expect(c.asking(p)).toBe(false);
    c.ask(p);
    expect(c.asking(p)).toBe(false);
    // Each ask is answered (the frame is told no again, and drops its write).
    expect(seen).toEqual(['m_a', 'm_a', 'm_a']);
    expect(c.allowed('m_a')).toBe(false);
    const next = new ProgramCopy(localStorage, 'u_1');
    next.ask(p);
    expect(next.asking(p)).toBe(true);
    c.close();
    next.close();
  });

  it('[secure] an ask grants nothing, however often', () => {
    const c = new ProgramCopy(localStorage, 'u_1');
    for (let i = 0; i < 5; i++) c.ask(pane('m_a'));
    expect(c.allowed('m_a')).toBe(false);
    expect(localStorage.getItem(copyKey('u_1', 'm_a'))).toBe('asked');
    expect(localStorage.length).toBe(1);
    c.close();
  });

  it('another tab of this browser revoking reaches this one', () => {
    const c = new ProgramCopy(localStorage, 'u_1');
    const seen: (string | null)[] = [];
    c.subscribe((m) => seen.push(m));
    window.dispatchEvent(
      new StorageEvent('storage', { key: copyKey('u_1', 'm_a'), oldValue: 'allow', newValue: 'asked' }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: copyKey('u_2', 'm_a') }));
    window.dispatchEvent(new StorageEvent('storage', { key: railKey('u_1') }));
    expect(seen).toEqual(['m_a']);
    c.close();
  });

  it("removed at sign-out; a sign-in keeps its own user's and removes the rest", () => {
    localStorage.setItem(copyKey('u_1', 'm_a'), 'allow');
    localStorage.setItem(copyKey('u_12', 'm_a'), 'allow');
    localStorage.setItem(railKey('u_1'), 'hidden');
    forgetWorkspaces(localStorage, 'u_1');
    expect(localStorage.getItem(copyKey('u_1', 'm_a'))).toBe('allow');
    expect(localStorage.getItem(copyKey('u_12', 'm_a'))).toBeNull();
    expect(localStorage.getItem(railKey('u_1'))).toBe('hidden');
    forgetWorkspaces(localStorage);
    expect(localStorage.length).toBe(0);
  });
});
