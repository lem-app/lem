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

import { createRoot } from 'react-dom/client';
import { App } from './App';
import { readConfig } from './lib/config';
import { IconDefaults } from './lib/icons';
import { captureInvitation, tabStorage } from './lib/sharing';
import './index.css';

// An invitation's token leaves the address bar before anything else runs.
const invitationCaptured = captureInvitation(location, history, tabStorage());

const root = document.getElementById('root');
if (root === null) throw new Error('no #root');
createRoot(root).render(
  <IconDefaults>
    <App cfg={readConfig()} invitationCaptured={invitationCaptured} />
  </IconDefaults>,
);
