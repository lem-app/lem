// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Neither document makes a home-screen launch a standalone app: with no address bar, the
// page's origin would be hidden.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ICON = '/node_modules/@lem/design-system/brand/apple-touch-icon.png';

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

  it('stays a browser tab: no standalone mode, no manifest', () => {
    expect(doc.querySelector('meta[name="apple-mobile-web-app-capable"]')).toBeNull();
    expect(doc.querySelector('meta[name="mobile-web-app-capable"]')).toBeNull();
    expect(doc.querySelector('link[rel="manifest"]')).toBeNull();
  });
});
