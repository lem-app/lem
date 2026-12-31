// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import pkg from '../package.json';

const read = (file: string) => readFileSync(file, 'utf8');
const names = (css: string) => [...css.matchAll(/^ {2}(--[\w-]+):/gm)].map((m) => m[1]);
const modules = readdirSync('react').map((f) => `./react/${f}`);

describe('the package', () => {
  it('exports every module of react/, and nothing that is not there', () => {
    const files = Object.values(pkg.exports);
    expect(files.filter((f) => f.startsWith('./react/')).sort()).toEqual(modules.sort());
    for (const f of files) expect(existsSync(f.replace('/*', '')), f).toBe(true);
  });

  it('ships what it exports', () => {
    for (const f of Object.values(pkg.exports)) expect(pkg.files).toContain(f.split('/')[1]);
  });

  it('imports only itself and what it declares', () => {
    const declared = [...Object.keys(pkg.dependencies), ...Object.keys(pkg.peerDependencies)];
    const own = modules.map((m) => m.replace(/^\.\/react\/|\.tsx?$/g, ''));
    for (const m of modules)
      for (const [, name = ''] of read(m).matchAll(/\b(?:from|import|require)\s*\(?\s*['"`]([^'"`]+)/g))
        expect([...declared, ...own.map((o) => `./${o}`)], m).toContain(name);
    for (const f of ['tokens.css', 'theme.css', 'fonts.css'])
      for (const [, path = ''] of read(f).matchAll(/(?:@import |@source |url\()['"]?([^'")]+)/g))
        expect(pkg.files, f).toContain(path.split('/')[1]);
  });

  it('gives Tailwind each token under its own name', () => {
    const theme = read('theme.css');
    const mapped = theme.slice(theme.indexOf('@theme'), theme.indexOf('@layer'));
    expect(names(mapped)).toEqual(names(read('tokens.css')));
    for (const m of mapped.matchAll(/(--[\w-]+): var\((--[\w-]+)\)/g)) expect(m[2]).toBe(m[1]);
  });

  it('shows every component in the catalog', () => {
    const catalog = ['.storybook/preview.tsx', ...readdirSync('catalog/stories').map((f) => `stories/${f}`)]
      .map((f) => read(`catalog/${f}`))
      .join('\n');
    for (const f of modules.filter((m) => m.endsWith('.tsx')))
      expect(catalog).toContain(`'@lem/design-system/${f.slice(2, -4)}'`);
  });
});
