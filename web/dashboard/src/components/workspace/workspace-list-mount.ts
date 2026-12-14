// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * Where the workspace list (WorkspaceList.tsx) is mounted:
 * in the left sidebar, under the navigation (no top bar on the view), or as
 * tabs above the panes. One decision, here: the shell (AppShell, Sidebar)
 * and the view (WorkspaceView) read it, and nothing else depends on it.
 */
export const LIST_MOUNT: 'sidebar' | 'toolbar' = 'sidebar';
