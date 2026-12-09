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

// Add to Home Screen (ADR-0014 §13): the dashboard's document and the tab
// shell's both give Lem's icon, from the page's own origin, and the name
// "Lem" (the shell's until it knows the resource); neither makes a
// home-screen launch a standalone app, whose missing address bar would hide
// whose origin the page is on.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ICON = '/src/assets/brand/apple-touch-icon.png';

function head(file: string): Document {
  const html = readFileSync(resolve(process.cwd(), file), 'utf8');
  return new DOMParser().parseFromString(html, 'text/html');
}

describe.each(['index.html', 'tab.html'])('%s, added to the home screen', (file) => {
  const doc = head(file);

  it('gives Lem’s 180 px icon, bundled (the build serves it from the page’s own origin)', () => {
    const links = [...doc.querySelectorAll('link[rel="apple-touch-icon"]')];
    expect(links.map((l) => [l.getAttribute('href'), l.getAttribute('sizes')])).toEqual([[ICON, '180x180']]);
  });

  it('is named Lem', () => {
    expect(doc.querySelector('meta[name="apple-mobile-web-app-title"]')?.getAttribute('content')).toBe('Lem');
  });

  it('[secure] stays a browser tab: no standalone mode, no manifest', () => {
    expect(doc.querySelector('meta[name="apple-mobile-web-app-capable"]')).toBeNull();
    expect(doc.querySelector('meta[name="mobile-web-app-capable"]')).toBeNull();
    expect(doc.querySelector('link[rel="manifest"]')).toBeNull();
  });
});

describe('the icon', () => {
  it('is a 180 × 180 PNG with no transparency (iOS draws a transparent one on black)', () => {
    const png = readFileSync(resolve(process.cwd(), 'src/assets/brand/apple-touch-icon.png'));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.toString('latin1', 12, 16)).toBe('IHDR');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([180, 180]);
    // Colour type 2 is RGB: no alpha channel at all.
    expect(png[25]).toBe(2);
  });
});
