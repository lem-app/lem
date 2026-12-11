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

/**
 * Where the workspace list (WorkspaceList.tsx) is mounted with LEM_PANES on:
 * in the left sidebar, under the navigation (no top bar on the view), or as
 * tabs above the panes. One decision, here: the shell (AppShell, Sidebar)
 * and the view (WorkspaceView) read it, and nothing else depends on it.
 */
export const LIST_MOUNT: 'sidebar' | 'toolbar' = 'sidebar';
