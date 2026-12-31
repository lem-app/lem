// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import { keyboardViewport } from '../react/viewport';

describe('keyboardViewport', () => {
  it('is null with no keyboard, or where the layout viewport shrinks itself (Chrome on Android)', () => {
    expect(keyboardViewport(null, 844)).toBeNull();
    expect(keyboardViewport({ height: 844, offsetTop: 0, scale: 1 }, 844)).toBeNull();
    expect(keyboardViewport({ height: 500, offsetTop: 0, scale: 1 }, 500)).toBeNull();
  });

  it("is the visible part of the page under Safari's keyboard", () => {
    expect(keyboardViewport({ height: 480.4, offsetTop: 120.2, scale: 1 }, 844)).toEqual({
      top: 120,
      height: 480,
    });
  });

  it('ignores pinch zoom, which is no keyboard', () => {
    expect(keyboardViewport({ height: 422, offsetTop: 100, scale: 2 }, 844)).toBeNull();
  });
});
