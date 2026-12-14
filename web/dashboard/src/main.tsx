// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { createRoot } from 'react-dom/client';
import { App } from './App';
import { readConfig } from './lib/config';
import { IconDefaults } from './lib/icons';
import { lockRoot } from './lib/root-lock';
import { captureTabOpen } from './lib/own-tab';
import { captureInvitation, tabStorage } from './lib/sharing';
import './index.css';

// An invitation's token leaves the address bar before anything else runs.
const invitationCaptured = captureInvitation(location, history, tabStorage());
// So does a resource's own-tab open: kept in memory.
captureTabOpen(location, history);

// The page never moves (lib/root-lock.ts): Safari's keyboard and touches
// left it offset and pannable on an iPad.
lockRoot();

const root = document.getElementById('root');
if (root === null) throw new Error('no #root');
createRoot(root).render(
  <IconDefaults>
    <App cfg={readConfig()} invitationCaptured={invitationCaptured} />
  </IconDefaults>,
);
