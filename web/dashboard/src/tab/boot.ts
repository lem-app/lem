// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Imported first by main.tsx: the address is / before anything else of the shell runs or asks the
// network.

import { captureAddress, type Landing } from './address';

export const landing: Landing = captureAddress(location, history);
