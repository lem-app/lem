// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The appearance handed to a terminal opened in its own tab: that tab's origin cannot read this
// one's storage, so the dashboard puts the kept prefs in the fragment of the address it opens, and
// the tab keeps them in its own. Anyone can send such an address, so what is read goes through
// cleanPrefs like anything read from storage: at worst it sets a look the user could have chosen.
//
// One member, look=, of dot-separated fields in a fixed order, each in [A-Za-z0-9_-]:
//   2 . theme . follow . light . dark . custom . customLight . customDark . font . size . lh .
//   weight . pad . shape . agent
// A colour set is its hex without # (bg fg cursor, the 16 ansi, then sel, 6 or 8), empty for none;
// the font is base64url of its name, empty for the page's own; size is empty for the page's own;
// agent is the Agent view's theme _ size _ mono (1 or 0).

import { CUSTOM, cleanPrefs, type LookPrefs } from './term-look';
import type { Colours } from '@/lib/term-themes';

export const LOOK_MEMBER = 'look';
const VERSION = '2';
const FIELDS = 15;
// The largest valid prefs encode to under 560 characters; more is not ours.
export const MAX_LOOK = 640;
const SAFE = /^[A-Za-z0-9_.-]*$/;
const HEX = /^(?:[0-9a-f]{6}){20}(?:[0-9a-f]{2})?$/;
const NUM = /^[0-9]{1,3}$/;
const ID = /^[a-z0-9-]{1,32}$/;

function colours(c: Colours | null): string {
  if (c === null) return '';
  return [c.bg, c.fg, c.cursor, ...c.ansi, c.sel].map((x) => x.slice(1)).join('');
}

function readColours(s: string): unknown {
  if (!HEX.test(s)) return null;
  const at = (n: number) => `#${s.slice(n * 6, n * 6 + 6)}`;
  return {
    bg: at(0),
    fg: at(1),
    cursor: at(2),
    ansi: Array.from({ length: 16 }, (_, i) => at(3 + i)),
    sel: `#${s.slice(19 * 6)}`,
  };
}

function readAgent(s: string): unknown {
  const [theme, size, mono] = s.split('_');
  return { theme, size: size !== undefined && NUM.test(size) ? Number(size) : undefined, mono: mono === '1' };
}

const toB64Url = (ascii: string) => btoa(ascii).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function fromB64Url(s: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(s)) return null;
  try {
    return atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return null;
  }
}

export function encodeLook(p: LookPrefs): string {
  const c = cleanPrefs(p);
  return [
    VERSION,
    c.theme,
    c.follow ? '1' : '0',
    c.light,
    c.dark,
    colours(c.custom),
    colours(c.customLight),
    colours(c.customDark),
    c.font === null ? '' : toB64Url(c.font),
    c.size === null ? '' : String(c.size),
    String(c.lh),
    String(c.weight),
    String(c.pad),
    c.shape,
    [c.agent.theme, c.agent.size, c.agent.mono ? '1' : '0'].join('_'),
  ].join('.');
}

// Null for anything not of this shape; a field of the shape but not a value the schema takes is
// its default, by cleanPrefs.
export function decodeLook(s: string): LookPrefs | null {
  if (s.length > MAX_LOOK || !SAFE.test(s)) return null;
  const all = s.split('.');
  if (all.length !== FIELDS || all[0] !== VERSION) return null;
  const f = (n: number) => all[n] ?? '';
  const id = (x: string) => (ID.test(x) || x === CUSTOM ? x : undefined);
  const num = (x: string) => (NUM.test(x) ? Number(x) : undefined);
  return cleanPrefs({
    theme: id(f(1)),
    follow: f(2) === '1',
    light: id(f(3)),
    dark: id(f(4)),
    custom: readColours(f(5)),
    customLight: readColours(f(6)),
    customDark: readColours(f(7)),
    font: f(8) === '' ? null : fromB64Url(f(8)),
    size: f(9) === '' ? null : num(f(9)),
    lh: num(f(10)),
    weight: num(f(11)),
    pad: num(f(12)),
    shape: f(13),
    agent: readAgent(f(14)),
  });
}

// The fragment without its look member, and the look it held: none if absent, repeated or bad.
export function takeLook(hash: string): { rest: string; look: LookPrefs | null } {
  if (!hash.startsWith('#')) return { rest: hash, look: null };
  const parts = hash.slice(1).split('&');
  const prefix = `${LOOK_MEMBER}=`;
  const looks = parts.filter((x) => x.startsWith(prefix));
  const others = parts.filter((x) => !x.startsWith(prefix));
  const rest = others.length === 0 || (others.length === 1 && others[0] === '') ? '' : `#${others.join('&')}`;
  const [one] = looks;
  const look = looks.length === 1 && one !== undefined ? decodeLook(one.slice(prefix.length)) : null;
  return { rest, look };
}
