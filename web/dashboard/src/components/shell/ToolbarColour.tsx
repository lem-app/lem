// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useOverhang } from '@/lib/viewport';

// Under its toolbar Safari on iOS lays one colour: the background-color of the fixed box at the end
// of the viewport, if that is wide, over 10 px high and no taller than the viewport, else the page's
// (WebKit's LocalFrameView::fixedContainerEdges). This is that box. Its background is clipped to a
// content box with no height, so it covers nothing.
export function ToolbarColour({ colour }: { colour: string | undefined }) {
  if (useOverhang() === 0 || colour === undefined) return null;
  return (
    <div
      aria-hidden="true"
      data-testid="toolbar-colour"
      className="pointer-events-none fixed right-[env(safe-area-inset-right)] bottom-0 left-[env(safe-area-inset-left)] z-10 h-4 bg-clip-content pt-4"
      style={{ backgroundColor: colour }}
    />
  );
}
