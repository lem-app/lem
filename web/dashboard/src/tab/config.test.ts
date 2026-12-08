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
import { readTabConfig } from './config';

const CORE = 'abcdefghijklmnopqrst';

function doc(meta: Record<string, string>): Document {
  const d = document.implementation.createHTMLDocument('');
  for (const [name, content] of Object.entries(meta)) {
    const m = d.createElement('meta');
    m.setAttribute('name', name);
    m.setAttribute('content', content);
    d.head.append(m);
  }
  return d;
}

const SPLICED = {
  'lem-cp-origin': 'https://app.lem.test',
  'lem-origin-suffix': 'u.lem.test',
  'lem-origin-port': '',
  'lem-build': '0123456789ab',
};

const at = (href: string) => {
  const u = new URL(href);
  return { protocol: u.protocol, hostname: u.hostname, port: u.port, origin: u.origin };
};

describe("the shell's place (ADR-0014 §3.2, §3.3)", () => {
  it('reads the spliced values on its own t host', () => {
    expect(readTabConfig(doc(SPLICED), at(`https://t${CORE}.u.lem.test/`))).toEqual({
      cpOrigin: 'https://app.lem.test',
      suffix: 'u.lem.test',
      port: '',
      build: '0123456789ab',
      origin: `https://t${CORE}.u.lem.test`,
      core: CORE,
      label: `t${CORE}`,
    });
  });

  it('[secure] runs on a t host of the configured suffix and port only, over https', () => {
    for (const href of [
      `https://a${CORE}.u.lem.test/`, // an app's host
      `https://r${CORE}.u.lem.test/`, // a terminal's
      `https://t${CORE}.evil.test/`, // another suffix
      `https://t${CORE}.x.u.lem.test/`, // a label under another
      `https://t${CORE}.u.lem.test:8443/`, // another port
      `http://t${CORE}.u.lem.test/`, // not https
      `https://tabc.u.lem.test/`, // not a core
      'https://app.lem.test/', // the dashboard
    ])
      expect(() => readTabConfig(doc(SPLICED), at(href)), `[secure] ran at ${href}`).toThrow();
  });

  it('[secure] takes the control plane only as an https origin, and nothing unspliced', () => {
    const t = at(`https://t${CORE}.u.lem.test/`);
    for (const bad of [
      { 'lem-cp-origin': 'http://app.lem.test' },
      { 'lem-cp-origin': 'https://app.lem.test/x' },
      { 'lem-cp-origin': '' },
      { 'lem-origin-suffix': '' },
      { 'lem-build': '' },
      { 'lem-origin-port': '0' },
    ])
      expect(() => readTabConfig(doc({ ...SPLICED, ...bad }), t), JSON.stringify(bad)).toThrow();
  });
});
