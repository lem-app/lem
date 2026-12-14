// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
