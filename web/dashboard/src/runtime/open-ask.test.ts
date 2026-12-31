// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hostEnds, OPEN_ASKS, OpenRate, openPage, pastedReturn } from './open-ask';

const { cases, returns, backs } = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/vectors/wire/open-ask.json'), 'utf8'),
) as {
  cases: { id: string; url: string; ok: boolean; host: string }[];
  returns: { id: string; url: string; at: string }[];
  backs: { id: string; url: string; ok: boolean }[];
};

describe('openPage: the dashboard holds the address by itself', () => {
  it('decides the shared cases as the engine and the frame do', () => {
    expect(cases.length).toBeGreaterThan(20);
    for (const c of cases) {
      const p = openPage(c.url);
      // The engine leaves a name under localhost to the page, which has no app for one.
      expect(p !== null, c.id).toBe(c.ok && !c.host.endsWith('.localhost'));
      if (p !== null) expect(p.host.replace(/:\d+$/, ''), c.id).toBe(c.host);
    }
  });

  it("the machine's own address is an app's page, never one this device opens", () => {
    expect(openPage('http://localhost:3000')).toEqual({
      href: 'http://localhost:3000/',
      host: 'localhost:3000',
      app: { port: 3000, page: { path: '/' } },
    });
    expect(openPage('http://127.0.0.1/a?b=c#d')?.app).toEqual({
      port: 80,
      page: { path: '/a?b=c', hash: '#d' },
    });
    expect(openPage('https://github.com:8443/a')).toEqual({
      href: 'https://github.com:8443/a',
      host: 'github.com:8443',
    });
    // No app is reached on port 0, nor at a page its address cannot say.
    expect(openPage('http://localhost:0/')).toBeNull();
    expect(openPage('http://localhost:3000//evil.test/')).toBeNull();
  });
});

describe('A sign-in that returns to the machine', () => {
  const back = 'http://localhost:54545/callback';

  it('returns where the engine and the frame say it does, or is not asked about', () => {
    expect(returns.length).toBeGreaterThan(20);
    for (const c of returns) expect(openPage(c.url)?.back ?? '', c.id).toBe(c.at);
  });

  it('ended on what the shared cases say, as a browser hands it over', () => {
    expect(returns[0]?.at).toBe(back);
    for (const c of backs) {
      // A browser copies none with a new line or a space at its end, or with letters of another script.
      if (!/^[!-~]*$/.test(c.url) || c.url.includes('#') || c.id === 'a-step-up') continue;
      expect(pastedReturn(back, c.url), c.id).toBe(c.ok ? c.url : null);
    }
  });

  it('is at a host that is ASCII, by the shared cases, so that none looks like another or turns the text round', () => {
    const hosts = cases.flatMap((c) => openPage(c.url)?.host ?? []);
    expect(hosts.length).toBeGreaterThan(15);
    for (const h of hosts) expect(h).toMatch(/^[a-z0-9._:[\]-]+$/);
  });

  it.each(['http://localhost:8080', 'https://localhost:8080', 'https://127.0.0.1', 'https://a.localhost'])(
    'is not at the machine itself, as %s',
    (at) => {
      expect(openPage(`${at}/authorize?redirect_uri=${back}`)).toBeNull();
    },
  );

  it.each([
    ['id.example', '', 'id.example'],
    ['id.example:8443', '', 'id.example:8443'],
    ['[2001:db8::1]:8443', '', '[2001:db8::1]:8443'],
    // One of the longest suffixes there are, *.airflow.cn-north-1.on.amazonwebservices.com.cn.
    [
      'bank.example.mine.a.airflow.cn-north-1.on.amazonwebservices.com.cn',
      'bank.example.',
      'mine.a.airflow.cn-north-1.on.amazonwebservices.com.cn',
    ],
  ])('%s may be cut in its start alone', (host, start, end) => {
    expect(hostEnds(host)).toEqual([start, end]);
  });

  it('ended on port 80, which a browser leaves out', () => {
    const at = openPage('https://id.example/authorize?redirect_uri=http://localhost:80/callback')?.back ?? '';
    for (const pasted of [
      'http://localhost/callback?code=a',
      'localhost/callback?code=a',
      'http://localhost:80/callback?code=a',
    ])
      expect(pastedReturn(at, pasted), pasted).toBe('http://localhost/callback?code=a');
    expect(pastedReturn(at, 'http://localhost:8080/callback?code=a')).toBeNull();
  });

  it.each([
    [' http://localhost:54545/callback?code=a\n', `${back}?code=a`],
    ['localhost:54545/callback?code=a&state=b', `${back}?code=a&state=b`],
    ['http://localhost:54545/callback?code=a#_=_', `${back}?code=a`],
    ['http://localhost:54545/callback?name=\u00e9', `${back}?name=%C3%A9`],
    ['http://localhost:54545/callback/../admin?code=a', null],
    ['localhost:1/callback?code=a', null],
    ['a code', null],
    ['', null],
  ])('takes %j as it was copied', (text, want) => {
    expect(pastedReturn(back, text)).toBe(want);
  });
});

describe('OpenRate', () => {
  it('a terminal: three at once, then one in twenty seconds, and never more saved up', () => {
    const r = new OpenRate();
    const took = (now: number) =>
      Array.from({ length: 100 }, () => r.take('t', 'm', now)).filter(Boolean).length;
    expect(took(0)).toBe(OPEN_ASKS.burst);
    expect(took(OPEN_ASKS.everyMs - 1)).toBe(0);
    expect(took(OPEN_ASKS.everyMs)).toBe(1);
    expect(took(100 * OPEN_ASKS.everyMs)).toBe(OPEN_ASKS.burst);
  });

  it('a machine: ten in ten minutes, over all its terminals; another machine has its own', () => {
    const r = new OpenRate();
    let shown = 0;
    for (let i = 0; i < 20; i++) if (r.take(`t${i}`, 'm', i)) shown++;
    expect(shown).toBe(OPEN_ASKS.machine);
    expect(r.take('t98', 'm2', 20)).toBe(true);
    expect(r.take('t99', 'm', OPEN_ASKS.machineMs - 1)).toBe(false);
    expect(r.take('t99', 'm', OPEN_ASKS.machineMs)).toBe(true);
  });

  it('is quiet after a Cancel, for that terminal', () => {
    const r = new OpenRate();
    r.cancelled('t', 0);
    expect(r.take('t', 'm', OPEN_ASKS.quietMs - 1)).toBe(false);
    expect(r.take('t2', 'm', 1)).toBe(true);
    expect(r.take('t', 'm', OPEN_ASKS.quietMs)).toBe(true);
  });
});
