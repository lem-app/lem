// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The Agent view's settings: its appearance, kept on this device with the terminal's, as it changes,
// and drawn at once in every open Agent view; and which of herdr's sessions it lists and opens.

import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { Label, Select } from '@lem/design-system/react/card';
import { Switch } from '@lem/design-system/react/switch';
import { onPanesMode, panesMode, setPanesMode, type PanesMode } from '@/runtime/panes-mode';
import {
  BOUNDS,
  onLookChange,
  savedPrefs,
  savePrefs,
  type AgentPrefs,
  type AgentTheme,
} from '@/runtime/term-look';

const THEMES: readonly (readonly [AgentTheme, string])[] = [
  ['app', 'Match the app'],
  ['terminal', 'Match the terminal'],
];

const PANES: readonly (readonly [PanesMode, string])[] = [
  ['every', 'Every pane'],
  ['focused', 'Focused pane'],
];

export function AgentAppearanceSettings() {
  const [value, setValue] = useState(() => savedPrefs().agent);
  useEffect(() => onLookChange(() => setValue(savedPrefs().agent)), []);
  const set = (change: Partial<AgentPrefs>) => {
    const agent = { ...value, ...change };
    setValue(agent);
    // The terminal's part as it is kept now: another tab may have changed it.
    savePrefs({ ...savedPrefs(), agent });
  };
  const panes = useSyncExternalStore(onPanesMode, panesMode);
  const ids = { panes: useId(), theme: useId(), size: useId(), mono: useId() };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={ids.theme}>Theme</Label>
        <Select
          id={ids.theme}
          value={value.theme}
          onChange={(e) => set({ theme: e.target.value as AgentTheme })}
        >
          {THEMES.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor={ids.size}>Text size</Label>
          <span className="text-xs tabular-nums text-muted-foreground" aria-hidden="true">
            {value.size} px
          </span>
        </div>
        <input
          id={ids.size}
          type="range"
          className="w-full accent-primary"
          min={BOUNDS.agentSize[0]}
          max={BOUNDS.agentSize[1]}
          step={1}
          value={value.size}
          aria-valuetext={`${value.size} px`}
          onChange={(e) => set({ size: Number(e.target.value) })}
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor={ids.mono}>Code in the terminal&apos;s font</Label>
        <Switch id={ids.mono} checked={value.mono} onCheckedChange={(mono) => set({ mono })} />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={ids.panes}>herdr sessions</Label>
        <Select id={ids.panes} value={panes} onChange={(e) => setPanesMode(e.target.value as PanesMode)}>
          {PANES.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </Select>
      </div>
    </div>
  );
}
