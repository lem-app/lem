// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The terminal's appearance: in Settings, kept as it changes; and over a live terminal, from its
// More menu, drawn in every terminal as it changes and kept only on Save.

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Button } from '@lem/design-system/react/button';
import { Alert, Input, Label, Select, Textarea } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import { Switch } from '@lem/design-system/react/switch';
import { FONT_NAME, readGhostty, readNothing } from '@/lib/ghostty';
import { installedFonts } from '@/lib/fonts';
import { THEMES, contrast, type Colours } from '@/lib/term-themes';
import { TerminalPreview } from './TerminalPreview';
import {
  BOUNDS,
  CUSTOM,
  DEFAULT_PREFS,
  coloursIn,
  customOf,
  deviceDark,
  lookOf,
  onLookChange,
  previewPrefs,
  savedPrefs,
  savePrefs,
  withColour,
  withGhostty,
  type LookPrefs,
  type Shape,
} from '@/runtime/term-look';

const ANSI_LABELS = [
  'Black',
  'Red',
  'Green',
  'Yellow',
  'Blue',
  'Magenta',
  'Cyan',
  'White',
  'Bright black',
  'Bright red',
  'Bright green',
  'Bright yellow',
  'Bright blue',
  'Bright magenta',
  'Bright cyan',
  'Bright white',
];

const OTHER = '\u0000other';

function useDeviceDark(): boolean {
  return useSyncExternalStore(onLookChange, deviceDark);
}

function Row({ label, htmlFor, children }: { label: string; htmlFor: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  );
}

function ThemeSelect({
  id,
  value,
  custom,
  onChange,
}: {
  id: string;
  value: string;
  custom: boolean;
  onChange: (v: string) => void;
}) {
  return (
    <Select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
      {THEMES.map((t) => (
        <option key={t.id} value={t.id}>
          {t.name}
        </option>
      ))}
      {custom && <option value={CUSTOM}>Custom</option>}
    </Select>
  );
}

function Range({
  label,
  value,
  bounds,
  step = 1,
  show,
  onChange,
}: {
  label: string;
  value: number;
  bounds: readonly [number, number];
  step?: number;
  show: (n: number) => string;
  onChange: (n: number) => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor={id}>{label}</Label>
        <span className="text-xs tabular-nums text-muted-foreground" aria-hidden="true">
          {show(value)}
        </span>
      </div>
      <input
        id={id}
        type="range"
        className="w-full accent-primary"
        min={bounds[0]}
        max={bounds[1]}
        step={step}
        value={value}
        aria-valuetext={show(value)}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </div>
  );
}

function Swatch({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div className="flex min-w-0 items-center gap-2">
      <input
        id={id}
        type="color"
        className="size-7 shrink-0 cursor-pointer rounded border border-input bg-surface p-0.5"
        value={value.slice(0, 7)}
        onChange={(e) => onChange(e.target.value.toLowerCase())}
      />
      <label htmlFor={id} className="truncate text-xs text-secondary-foreground">
        {label}
      </label>
    </div>
  );
}

function ColourFields({ colours, set }: { colours: Colours; set: (c: Partial<Colours>) => void }) {
  // The selection keeps its alpha: a colour field has none.
  const alpha = colours.sel.slice(7);
  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-2 pt-2">
      <Swatch label="Background" value={colours.bg} onChange={(bg) => set({ bg })} />
      <Swatch label="Text" value={colours.fg} onChange={(fg) => set({ fg })} />
      <Swatch label="Cursor" value={colours.cursor} onChange={(cursor) => set({ cursor })} />
      <Swatch label="Selection" value={colours.sel} onChange={(v) => set({ sel: v + alpha })} />
      {colours.ansi.map((c, i) => (
        <Swatch
          key={ANSI_LABELS[i]}
          label={ANSI_LABELS[i] ?? ''}
          value={c}
          onChange={(v) => set({ ansi: colours.ansi.map((x, j) => (j === i ? v : x)) })}
        />
      ))}
    </div>
  );
}

function Fold({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="group rounded-lg border border-border px-3 py-2">
      <summary className="cursor-pointer select-none text-[13px] font-medium text-secondary-foreground">
        {label}
      </summary>
      {children}
    </details>
  );
}

function GhosttyImport({ onRead }: { onRead: (text: string) => boolean }) {
  const id = useId();
  const [text, setText] = useState('');
  const [none, setNone] = useState(false);
  return (
    <div className="flex flex-col gap-2 pt-2">
      <Label htmlFor={id}>Ghostty theme or config</Label>
      <Textarea
        id={id}
        rows={4}
        spellCheck={false}
        className="font-mono"
        value={text}
        aria-invalid={none || undefined}
        onChange={(e) => {
          setText(e.target.value);
          setNone(false);
        }}
      />
      {none && <p className="text-xs text-red-700">Nothing in it to read.</p>}
      <Button
        size="sm"
        variant="outline"
        className="self-start"
        disabled={text.trim() === ''}
        onClick={() => {
          if (onRead(text)) setText('');
          else setNone(true);
        }}
      >
        Read
      </Button>
    </div>
  );
}

export function AppearanceForm({ value, onChange }: { value: LookPrefs; onChange: (p: LookPrefs) => void }) {
  const dark = useDeviceDark();
  const ids = {
    follow: useId(),
    theme: useId(),
    light: useId(),
    dark: useId(),
    font: useId(),
    other: useId(),
    cursor: useId(),
  };
  const fonts = useMemo(() => installedFonts(), []);
  const known = value.font === null || fonts.includes(value.font);
  const [otherOpen, setOtherOpen] = useState(!known);
  const [other, setOther] = useState(known ? '' : (value.font ?? ''));
  const colours = coloursIn(value, dark);
  const hard = contrast(colours.fg, colours.bg) < 3;
  const set = (p: Partial<LookPrefs>) => onChange({ ...value, ...p });
  const fontChoice = otherOpen ? OTHER : (value.font ?? '');
  const otherBad = other !== '' && !FONT_NAME.test(other);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor={ids.follow}>Follow the device&apos;s light or dark</Label>
        <Switch id={ids.follow} checked={value.follow} onCheckedChange={(follow) => set({ follow })} />
      </div>
      {value.follow ? (
        <div className="grid grid-cols-2 gap-3">
          <Row label="Light theme" htmlFor={ids.light}>
            <ThemeSelect
              id={ids.light}
              value={value.light}
              custom={customOf(value, 'light') !== null}
              onChange={(light) => set({ light })}
            />
          </Row>
          <Row label="Dark theme" htmlFor={ids.dark}>
            <ThemeSelect
              id={ids.dark}
              value={value.dark}
              custom={customOf(value, 'dark') !== null}
              onChange={(d) => set({ dark: d })}
            />
          </Row>
        </div>
      ) : (
        <Row label="Theme" htmlFor={ids.theme}>
          <ThemeSelect
            id={ids.theme}
            value={value.theme}
            custom={customOf(value, 'theme') !== null}
            onChange={(theme) => set({ theme })}
          />
        </Row>
      )}
      <Fold label="Colors">
        <ColourFields colours={colours} set={(c) => onChange(withColour(value, dark, c))} />
      </Fold>
      {hard && (
        <Alert variant="warning" className="py-2">
          Text and background are hard to tell apart.
        </Alert>
      )}
      <Row label="Font" htmlFor={ids.font}>
        <Select
          id={ids.font}
          value={fontChoice}
          onChange={(e) => {
            const v = e.target.value;
            setOtherOpen(v === OTHER);
            if (v === OTHER) {
              if (FONT_NAME.test(other)) set({ font: other });
              return;
            }
            set({ font: v === '' ? null : v });
          }}
        >
          <option value="">Default</option>
          {fonts.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
          <option value={OTHER}>Other…</option>
        </Select>
      </Row>
      {otherOpen && (
        <Row label="Font name" htmlFor={ids.other}>
          <Input
            id={ids.other}
            value={other}
            autoComplete="off"
            spellCheck={false}
            maxLength={64}
            aria-invalid={otherBad || undefined}
            onChange={(e) => {
              const v = e.target.value;
              setOther(v);
              if (v === '') set({ font: null });
              else if (FONT_NAME.test(v)) set({ font: v });
            }}
          />
          {otherBad && <p className="text-xs text-red-700">Letters, digits, spaces and . _ + - only.</p>}
        </Row>
      )}
      <div className="grid grid-cols-1 gap-4 min-[400px]:grid-cols-2">
        <Range
          label="Size"
          value={value.size ?? 14}
          bounds={BOUNDS.size}
          show={(n) => (value.size === null ? 'Default' : `${n} px`)}
          onChange={(size) => set({ size })}
        />
        <Range
          label="Line height"
          value={value.lh}
          bounds={BOUNDS.lh}
          step={5}
          show={(n) => (n / 100).toFixed(2)}
          onChange={(lh) => set({ lh })}
        />
        <Range
          label="Weight"
          value={value.weight}
          bounds={BOUNDS.weight}
          step={100}
          show={String}
          onChange={(weight) => set({ weight })}
        />
        <Range
          label="Padding"
          value={value.pad}
          bounds={BOUNDS.pad}
          show={(n) => `${n} px`}
          onChange={(pad) => set({ pad })}
        />
      </div>
      <Row label="Cursor" htmlFor={ids.cursor}>
        <Select id={ids.cursor} value={value.shape} onChange={(e) => set({ shape: e.target.value as Shape })}>
          <option value="block">Block</option>
          <option value="bar">Bar</option>
          <option value="underline">Underline</option>
        </Select>
      </Row>
      <Fold label="Import from Ghostty">
        <GhosttyImport
          onRead={(text) => {
            const r = readGhostty(text);
            if (readNothing(r)) return false;
            if (r.font !== undefined && !fonts.includes(r.font)) {
              setOtherOpen(true);
              setOther(r.font);
            }
            onChange(withGhostty(value, dark, r));
            return true;
          }}
        />
      </Fold>
      <Button
        size="sm"
        variant="ghost"
        className="self-start"
        onClick={() => {
          setOtherOpen(false);
          setOther('');
          // The Agent view's choice is its own section's: this resets the terminal's look only.
          onChange({ ...DEFAULT_PREFS, agent: value.agent });
        }}
      >
        Reset to default
      </Button>
    </div>
  );
}

// Settings: kept as it changes, with a sample drawn from the look terminals are sent.
export function AppearanceSettings() {
  const [value, setValue] = useState(savedPrefs);
  const dark = useDeviceDark();
  useEffect(() => onLookChange(() => setValue(savedPrefs())), []);
  return (
    <div className="flex flex-col gap-4">
      <TerminalPreview look={lookOf(value, dark)} />
      <AppearanceForm
        value={value}
        onChange={(p) => {
          setValue(p);
          savePrefs(p);
        }}
      />
    </div>
  );
}

// In a tab of its own, over the terminal, which draws it as it changes; Cancel puts back what was
// kept. Not modal: the terminal stays in view, on a phone above it.
export function AppearancePanel({ close }: { close: () => void }) {
  const [draft, setDraft] = useState(savedPrefs);
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  // Where the keys were as it opened (the More button, which its menu gives them back to): they
  // go back there as it closes.
  const [opener] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  useEffect(() => {
    title.current?.focus();
    return () => {
      previewPrefs(null);
      if (opener?.isConnected === true) opener.focus();
    };
  }, [opener]);
  return (
    <aside
      role="dialog"
      aria-labelledby={titleId}
      data-testid="appearance-panel"
      // Escape on the panel only, and not in a field that takes typing: what was chosen elsewhere
      // in it is not thrown away by a key meant for the field.
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        const t = e.target;
        if (t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && t.type === 'text')) return;
        e.preventDefault();
        close();
      }}
      className={cn(
        'fixed inset-x-0 bottom-0 z-40 flex max-h-[55dvh] flex-col border-t border-border bg-surface shadow-lg',
        'md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:w-96 md:border-l md:border-t-0',
      )}
    >
      <h2
        id={titleId}
        ref={title}
        tabIndex={-1}
        className="px-4 pb-2 pt-3 text-base font-semibold tracking-tight outline-none"
      >
        Appearance
      </h2>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3">
        <AppearanceForm
          value={draft}
          onChange={(p) => {
            setDraft(p);
            previewPrefs(p);
          }}
        />
      </div>
      <div className="flex justify-end gap-2 border-t border-border px-4 py-2.5">
        <Button size="sm" variant="outline" onClick={close}>
          Cancel
        </Button>
        <Button
          size="sm"
          onClick={() => {
            savePrefs(draft);
            close();
          }}
        >
          Save
        </Button>
      </div>
    </aside>
  );
}
