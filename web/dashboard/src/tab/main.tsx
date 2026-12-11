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

// The tab shell's entry (tab.html, ADR-0014 §3.3). boot is imported first:
// the address is / before anything else of the shell runs (§6).
import { landing } from './boot';
import { createRoot } from 'react-dom/client';
import { IconDefaults } from '@/lib/icons';
import { replaceUntilGone } from '@/lib/replace';
import { lockRoot } from '@/lib/root-lock';
import '@/theme.css';
import { TabApi } from './api';
import { readTabConfig, type TabConfig } from './config';
import { Refusal, REFUSED_TEXT, TabApp } from './TabApp';
import { TabShell, watchShown } from './shell';
import { IdbTabStore } from './store';

const root = document.getElementById('root');
if (root === null) throw new Error('no #root');
const view = createRoot(root);

let cfg: TabConfig | null = null;
try {
  cfg = readTabConfig();
} catch {
  cfg = null;
}

/** Workspaces on the dashboard (ADR-0015 §9): /workspaces once that route
 * exists; until then the Workspace route, which the bar's ?m=&r= query
 * reaches unread. */
const WORKSPACES_PATH = '/workspace';

/** What the shell cannot run without: a key that cannot be exported, its
 * store, and the lock that orders exchanges (§4.1). No fallback. */
const able =
  typeof crypto !== 'undefined' &&
  typeof crypto.subtle !== 'undefined' &&
  typeof indexedDB !== 'undefined' &&
  typeof navigator.locks !== 'undefined';

function storage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

if (cfg === null || !able) {
  view.render(
    <IconDefaults>
      <Refusal
        text={cfg === null ? REFUSED_TEXT.config : REFUSED_TEXT.browser}
        workspace={cfg === null ? null : `${cfg.cpOrigin}${WORKSPACES_PATH}`}
      />
    </IconDefaults>,
  );
} else {
  lockRoot();
  const shell = new TabShell({
    cfg,
    landing,
    store: new IdbTabStore(),
    api: new TabApi(),
    locks: navigator.locks,
    storage: storage(),
    go: (url) => location.replace(url),
    // Asked again while the page stays: the bounce to the dashboard
    // crosses browsing context groups (lib/replace.ts).
    bounce: (url, stuck) => replaceUntilGone(url, { gaveUp: stuck }),
  });
  // A page the bfcache gives back asks again before it shows anything (§8).
  watchShown(window, shell);
  view.render(
    <IconDefaults>
      <TabApp shell={shell} workspace={`${cfg.cpOrigin}${WORKSPACES_PATH}`} />
    </IconDefaults>,
  );
  void shell.run();
}
