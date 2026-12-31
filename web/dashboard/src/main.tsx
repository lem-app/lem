// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { createRoot } from 'react-dom/client';
import { IconDefaults } from '@lem/design-system/react/icons';
import { App } from './App';
import { captureAddLink } from './lib/add-link';
import { readConfig } from './lib/config';
import { keyboardReadout } from './lib/keyboard-readout';
import { lockRoot } from './lib/root-lock';
import { captureTabOpen } from './lib/own-tab';
import { captureInvitation, tabStorage } from './lib/sharing';
import './index.css';

// Tokens and a machine's link secret leave the address bar before anything else runs.
const addCaptured = captureAddLink(location, history, tabStorage());
const invitationCaptured = captureInvitation(location, history, tabStorage());
captureTabOpen(location, history);

// Safari's keyboard and touches left the page offset and pannable on an iPad.
lockRoot();
// Read before the router changes the address.
keyboardReadout();

// The key an earlier release kept in this browser: nothing reads it now.
try {
  indexedDB.deleteDatabase('lem-device');
} catch {
  // No storage here, so no key either.
}

const root = document.getElementById('root');
if (root === null) throw new Error('no #root');
createRoot(root).render(
  <IconDefaults>
    <App cfg={readConfig()} invitationCaptured={invitationCaptured} addCaptured={addCaptured} />
  </IconDefaults>,
);
