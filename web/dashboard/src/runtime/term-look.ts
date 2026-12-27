// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The terminal's appearance: a choice of this browser, kept in its storage and sent to every
// terminal frame (init's look, then a look message at each change). Untouched, it is Lem Dark at
// the page's own font and size: what terminals looked like before it. A preview (the Appearance
// panel over a live terminal) is drawn without being kept, until it is saved or cancelled.

import type { AgentBar, AgentLook, TermLook } from '@/api/types';
import { FONT_NAME, type GhosttyRead } from '@/lib/ghostty';
import { LEM_DARK, themeById, type Colours } from '@/lib/term-themes';

export const LOOK_KEY = 'lem.terminal.look.v1';
export const CUSTOM = 'custom';

export type Shape = TermLook['shape'];

// The Agent view's own appearance, kept with the terminal's. app: the app's colours, light while
// the app has no dark, whatever the device's setting; terminal: the terminal's colours. A value
// kept by an earlier build (light, dark) is not one of these, so it reads as app.
export type AgentTheme = 'app' | 'terminal';
export interface AgentPrefs {
  theme: AgentTheme;
  size: number;
  // Code in the terminal's font, else the app's monospace.
  mono: boolean;
}
export const AGENT_THEMES: readonly AgentTheme[] = ['app', 'terminal'];
export const DEFAULT_AGENT: AgentPrefs = Object.freeze({ theme: 'app', size: 14, mono: false });

export interface LookPrefs {
  // A theme's id, or CUSTOM.
  theme: string;
  // The light and dark themes by the device's setting, in place of theme.
  follow: boolean;
  light: string;
  dark: string;
  // The colours changed from a theme, which CUSTOM names: one for each of theme, light and dark,
  // so a change made in one never touches another.
  custom: Colours | null;
  customLight: Colours | null;
  customDark: Colours | null;
  // Null: the page's own.
  font: string | null;
  size: number | null;
  lh: number;
  weight: number;
  pad: number;
  shape: Shape;
  agent: AgentPrefs;
}

export const DEFAULT_PREFS: LookPrefs = Object.freeze({
  theme: 'lem-dark',
  follow: false,
  light: 'lem-light',
  dark: 'lem-dark',
  custom: null,
  customLight: null,
  customDark: null,
  font: null,
  size: null,
  lh: 100,
  weight: 400,
  pad: 4,
  shape: 'block',
  agent: DEFAULT_AGENT,
});

export const BOUNDS = {
  size: [6, 28],
  lh: [100, 200],
  weight: [100, 900],
  pad: [0, 32],
  agentSize: [12, 20],
} as const;

const COLOUR = /^#[0-9a-f]{6}$/;
const SEL = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/;
const SHAPES: readonly Shape[] = ['block', 'bar', 'underline'];

function cleanColours(v: unknown): Colours | null {
  if (v === null || typeof v !== 'object') return null;
  const c = v as Record<string, unknown>;
  const ok = (x: unknown) => typeof x === 'string' && COLOUR.test(x);
  if (!ok(c.bg) || !ok(c.fg) || !ok(c.cursor) || typeof c.sel !== 'string' || !SEL.test(c.sel)) return null;
  if (!Array.isArray(c.ansi) || c.ansi.length !== 16 || !c.ansi.every(ok)) return null;
  return {
    bg: c.bg as string,
    fg: c.fg as string,
    cursor: c.cursor as string,
    sel: c.sel,
    ansi: [...(c.ansi as string[])],
  };
}

function cleanAgent(v: unknown): AgentPrefs {
  const a = v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const [lo, hi] = BOUNDS.agentSize;
  return {
    theme: AGENT_THEMES.includes(a.theme as AgentTheme) ? (a.theme as AgentTheme) : DEFAULT_AGENT.theme,
    size:
      Number.isInteger(a.size) && (a.size as number) >= lo && (a.size as number) <= hi
        ? (a.size as number)
        : DEFAULT_AGENT.size,
    mono: a.mono === true,
  };
}

// Storage is untrusted: each member is kept only as a value the schema takes, else its default.
export function cleanPrefs(v: unknown): LookPrefs {
  const p = v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const d = DEFAULT_PREFS;
  const custom = cleanColours(p.custom);
  const customLight = cleanColours(p.customLight);
  const customDark = cleanColours(p.customDark);
  const theme = (x: unknown, dflt: string, own: Colours | null) =>
    typeof x === 'string' && (themeById(x) !== undefined || (x === CUSTOM && own !== null)) ? x : dflt;
  const int = (x: unknown, [lo, hi]: readonly [number, number], dflt: number) =>
    Number.isInteger(x) && (x as number) >= lo && (x as number) <= hi ? (x as number) : dflt;
  return {
    theme: theme(p.theme, d.theme, custom),
    follow: p.follow === true,
    light: theme(p.light, d.light, customLight),
    dark: theme(p.dark, d.dark, customDark),
    custom,
    customLight,
    customDark,
    font: typeof p.font === 'string' && FONT_NAME.test(p.font) ? p.font : null,
    size: p.size === null ? null : Number.isInteger(p.size) ? int(p.size, BOUNDS.size, 0) || null : null,
    lh: int(p.lh, BOUNDS.lh, d.lh),
    weight: int(p.weight, BOUNDS.weight, d.weight),
    pad: int(p.pad, BOUNDS.pad, d.pad),
    shape: SHAPES.includes(p.shape as Shape) ? (p.shape as Shape) : d.shape,
    agent: cleanAgent(p.agent),
  };
}

export type Slot = 'theme' | 'light' | 'dark';
const CUSTOM_OF = { theme: 'custom', light: 'customLight', dark: 'customDark' } as const;

// Which choice is in use: the one theme, or the light or dark one by the device.
export function slotIn(p: LookPrefs, dark: boolean): Slot {
  return p.follow ? (dark ? 'dark' : 'light') : 'theme';
}

export function customOf(p: LookPrefs, slot: Slot): Colours | null {
  return p[CUSTOM_OF[slot]];
}

export function coloursOf(p: LookPrefs, slot: Slot): Colours {
  const id = p[slot];
  const own = customOf(p, slot);
  if (id === CUSTOM && own !== null) return own;
  return (themeById(id) ?? LEM_DARK).colours;
}

export function coloursIn(p: LookPrefs, dark: boolean): Colours {
  return coloursOf(p, slotIn(p, dark));
}

export function agentLookOf(a: AgentPrefs): AgentLook {
  return { scheme: a.theme === 'terminal' ? 'terminal' : 'light', size: a.size, mono: a.mono };
}

export function lookOf(p: LookPrefs, dark: boolean): TermLook {
  const c = coloursIn(p, dark);
  return {
    bg: c.bg,
    fg: c.fg,
    cursor: c.cursor,
    sel: c.sel,
    ansi: [...c.ansi],
    ...(p.font === null ? {} : { font: p.font }),
    ...(p.size === null ? {} : { size: p.size }),
    lh: p.lh,
    weight: p.weight,
    pad: p.pad,
    shape: p.shape,
    agent: agentLookOf(p.agent),
  };
}

// What lies behind a terminal's frame: the colour of what fills it.
export function backdropOf(look: TermLook, layout: AgentBar['layout'] | undefined): string {
  return layout === 'agent' && look.agent?.scheme !== 'terminal' ? 'var(--color-background)' : look.bg;
}

// One colour changed: the theme in use becomes Custom, from its colours.
export function withColour(p: LookPrefs, dark: boolean, change: Partial<Colours>): LookPrefs {
  const slot = slotIn(p, dark);
  const custom = { ...coloursOf(p, slot), ...change };
  custom.ansi = [...(change.ansi ?? custom.ansi)];
  return { ...p, [slot]: CUSTOM, [CUSTOM_OF[slot]]: custom };
}

// What a Ghostty file said, over the theme in use.
export function withGhostty(p: LookPrefs, dark: boolean, r: GhosttyRead): LookPrefs {
  const base = coloursIn(p, dark);
  const ansi = base.ansi.map((c, i) => r.ansi.get(i) ?? c);
  const change: Partial<Colours> = {
    ...(r.bg === undefined ? {} : { bg: r.bg }),
    ...(r.fg === undefined ? {} : { fg: r.fg }),
    ...(r.cursor === undefined ? {} : { cursor: r.cursor }),
    ...(r.sel === undefined ? {} : { sel: r.sel }),
    ansi,
  };
  const coloured = r.ansi.size > 0 || [r.bg, r.fg, r.cursor, r.sel].some((v) => v !== undefined);
  return {
    ...(coloured ? withColour(p, dark, change) : p),
    ...(r.font === undefined ? {} : { font: r.font }),
    ...(r.size === undefined ? {} : { size: r.size }),
    ...(r.shape === undefined ? {} : { shape: r.shape }),
  };
}

function deviceStorage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

export function loadPrefs(storage: Storage | null = deviceStorage()): LookPrefs {
  try {
    const raw = storage?.getItem(LOOK_KEY);
    return raw == null ? DEFAULT_PREFS : cleanPrefs(JSON.parse(raw));
  } catch {
    return DEFAULT_PREFS;
  }
}

const DARK_QUERY = '(prefers-color-scheme: dark)';
const darkMedia = (): MediaQueryList | null =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(DARK_QUERY)
    : null;

export function deviceDark(): boolean {
  return darkMedia()?.matches ?? true;
}

let saved: LookPrefs | null = null;
let draft: LookPrefs | null = null;
const listeners = new Set<() => void>();
let watching = false;

function changed(): void {
  for (const fn of [...listeners]) fn();
}

function watch(): void {
  if (watching || typeof window === 'undefined') return;
  watching = true;
  darkMedia()?.addEventListener('change', changed);
  // Another tab of this browser saved.
  window.addEventListener('storage', (e) => {
    if (e.key !== LOOK_KEY && e.key !== null) return;
    saved = null;
    changed();
  });
}

export function savedPrefs(): LookPrefs {
  saved ??= loadPrefs();
  return saved;
}

export function prefsNow(): LookPrefs {
  return draft ?? savedPrefs();
}

export function currentLook(): TermLook {
  return lookOf(prefsNow(), deviceDark());
}

export function savePrefs(p: LookPrefs, storage: Storage | null = deviceStorage()): void {
  saved = cleanPrefs(p);
  draft = null;
  try {
    storage?.setItem(LOOK_KEY, JSON.stringify(saved));
  } catch {
    // Kept for this page only.
  }
  changed();
}

// Drawn in every terminal, kept nowhere; null puts the saved one back.
export function previewPrefs(p: LookPrefs | null): void {
  draft = p === null ? null : cleanPrefs(p);
  changed();
}

export function onLookChange(fn: () => void): () => void {
  watch();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// For tests.
export function resetLookStore(): void {
  saved = null;
  draft = null;
  changed();
}
