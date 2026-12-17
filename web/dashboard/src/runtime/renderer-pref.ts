// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// "New terminal renderer": a choice of this device, off unless chosen. A terminal opened while it
// is on is drawn from the frames of the screen the machine sends (the frame's init says rows:
// true); where the engine sends none, the frame takes the byte stream as before. It is an
// experiment: only a staging deployment offers it, and elsewhere what is stored counts for nothing.

export const RENDERER_KEY = 'lem.terminal.renderer.v1';

function deviceStorage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

export function newRendererOn(staging: boolean, storage: Storage | null = deviceStorage()): boolean {
  if (!staging) return false;
  try {
    return storage?.getItem(RENDERER_KEY) === 'rows';
  } catch {
    return false;
  }
}

export function setNewRenderer(on: boolean, storage: Storage | null = deviceStorage()): void {
  try {
    if (on) storage?.setItem(RENDERER_KEY, 'rows');
    else storage?.removeItem(RENDERER_KEY);
  } catch {
    // A storage that refuses keeps the default: off.
  }
}
