// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The Workspaces view and the page's address, kept in step: /workspaces/<workspace>/<pane>.
// An address that came in (a load, Back, a link) moves the view; any other change of the view moves
// the address.

import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useLem } from '@/app-context';
import { parseRoute, setAddress, workspacePath, WORKSPACES_PATH, type Route } from '@/lib/router';

/** False while the address names a workspace that is not here, or not read yet. */
export function useWorkspaceAddress(route: Route): boolean {
  const { workspace } = useLem();
  const tiles = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tiles);
  const loaded = useSyncExternalStore(workspace.subscribe, () => workspace.loaded);
  const inStep = useRef<string | null>(null);
  // Before the paint, so another workspace than the address's is never seen.
  useLayoutEffect(() => {
    // Read now, not as rendered: an update may have run between the two.
    const path = location.pathname;
    const r = parseRoute(path);
    if (r.name !== 'workspace') {
      inStep.current = null;
      if (r.name === 'home' && path !== '/') setAddress('/', 'replace');
      return;
    }
    if (!workspace.loaded) return;
    if (r.id !== undefined && path !== inStep.current && !workspace.goTo(r.id, r.pane ?? null)) {
      setAddress('/', 'replace');
      return;
    }
    const now = workspace.snapshot.tiles;
    if (now === null) return;
    const want = now.current === null ? WORKSPACES_PATH : workspacePath(now.current.id, now.selected);
    if (want !== path) {
      // A workspace that is gone leaves no entry behind: Back to it would only go Home.
      const left = r.id !== undefined && r.id !== now.current?.id && workspace.workspaceIds.includes(r.id);
      inStep.current = want;
      setAddress(want, left ? 'push' : 'replace');
    }
    inStep.current = location.pathname;
  }, [workspace, route, tiles, loaded]);
  return (
    route.name !== 'workspace' ||
    route.id === undefined ||
    (loaded && tiles?.workspaces.some((w) => w.id === route.id) === true)
  );
}
