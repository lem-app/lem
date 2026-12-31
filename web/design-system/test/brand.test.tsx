// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { LemLogo } from '../react/brand';

afterEach(cleanup);

const shapes = (svg: string) => [...svg.matchAll(/points="([^"]+)"/g)].map((m) => m[1]);

describe('the logo', () => {
  it.each(['lem-black.svg', 'lem-white.svg'])('is the same drawing in React and in brand/%s', (file) => {
    render(<LemLogo />);
    const drawn = shapes(screen.getByRole('img', { name: 'Lem' }).outerHTML);
    expect(drawn).toHaveLength(3);
    expect(shapes(readFileSync(`brand/${file}`, 'utf8'))).toEqual(drawn);
  });
});

describe('the home-screen icon', () => {
  it('is a 180 × 180 PNG with no transparency (iOS draws a transparent one on black)', () => {
    const png = readFileSync('brand/apple-touch-icon.png');
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.toString('latin1', 12, 16)).toBe('IHDR');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([180, 180]);
    // Colour type 2 is RGB: no alpha channel at all.
    expect(png[25]).toBe(2);
  });
});
