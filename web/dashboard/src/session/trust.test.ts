// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it } from 'vitest';
import { askOnReturn, forgetAsk, toAsk, trustOf } from './trust';

const SHORT = { short_session: { ends_at: 1_800_000_000_000 } };

beforeEach(() => sessionStorage.clear());

describe('whether this browser is trusted', () => {
  it('a short session is not, and says when it ends', () => {
    expect(trustOf(SHORT)).toEqual({ trusted: false, endsAt: 1_800_000_000_000 });
  });

  it('a long one is', () => {
    expect(trustOf({})).toEqual({ trusted: true });
  });
});

describe('whether to ask', () => {
  const OPEN = { ...SHORT, can_trust: true };

  it('only in the tab that went to sign in, until it is answered', () => {
    expect(toAsk(sessionStorage, OPEN)).toBe(false);
    askOnReturn(sessionStorage);
    expect(toAsk(sessionStorage, OPEN)).toBe(true);
    expect(toAsk(sessionStorage, OPEN), 'a reload asks again').toBe(true);
    forgetAsk(sessionStorage);
    expect(toAsk(sessionStorage, OPEN)).toBe(false);
  });

  it('not once it was answered, here or in another tab', () => {
    askOnReturn(sessionStorage);
    expect(toAsk(sessionStorage, SHORT)).toBe(false);
  });

  it('never in a browser that is trusted already', () => {
    askOnReturn(sessionStorage);
    expect(toAsk(sessionStorage, { can_trust: true })).toBe(false);
  });

  it('not where the tab can keep nothing: the session stays short', () => {
    askOnReturn(null);
    expect(toAsk(null, OPEN)).toBe(false);
  });
});
