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

// The admin bundle's entry (admin.html, vite.admin.config.ts). Nothing
// outside src/admin imports this tree, so the user dashboard's bundle
// carries none of it (scripts/check-admin-bundle.mjs).

import { createRoot } from 'react-dom/client';
import { IconDefaults } from '@/lib/icons';
import '@/index.css';
import { App } from './App';

const root = document.getElementById('root');
if (root === null) throw new Error('no #root');
createRoot(root).render(
  <IconDefaults>
    <App />
  </IconDefaults>,
);
