// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// boot first: the address is / before anything else of the shell runs.
import { landing, readout } from './boot';
import { createRoot } from 'react-dom/client';
import { IconDefaults } from '@lem/design-system/react/icons';
import { keyboardReadout } from '@/lib/keyboard-readout';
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

let cfg: TabConfig | null;
try {
  cfg = readTabConfig();
} catch {
  cfg = null;
}

// Until /workspaces exists; the bar's ?m=&r= query reaches the Workspace route unread.
const WORKSPACES_PATH = '/workspace';

// No fallback: without a non-exportable key, its store and the exchange lock, the shell does not
// run.
const able =
  typeof crypto !== 'undefined' &&
  typeof crypto.subtle !== 'undefined' &&
  typeof indexedDB !== 'undefined' &&
  typeof navigator.locks !== 'undefined';

function tabStorage(): Storage | null {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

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
  keyboardReadout(window, readout);
  const shell = new TabShell({
    cfg,
    landing,
    store: new IdbTabStore(),
    api: new TabApi(),
    locks: navigator.locks,
    storage: storage(),
    tabStorage: tabStorage(),
    go: (url) => location.replace(url),
    // Asked again while the page stays: the bounce crosses browsing context groups.
    bounce: (url, stuck) => replaceUntilGone(url, { gaveUp: stuck }),
  });
  // A page the bfcache gives back asks again before it shows anything.
  watchShown(window, shell);
  view.render(
    <IconDefaults>
      <TabApp shell={shell} workspace={`${cfg.cpOrigin}${WORKSPACES_PATH}`} />
    </IconDefaults>,
  );
  void shell.run();
}
