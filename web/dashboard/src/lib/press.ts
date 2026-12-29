// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Chromium sends a press here, on the frame's element, when it has yet to draw that the frame takes
// presses again. Drawn before the lift, the lift goes to the frame, and is never heard here.
export const onFrame = (e: Event): boolean => e.target instanceof HTMLIFrameElement;
