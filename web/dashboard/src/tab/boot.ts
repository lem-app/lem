// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Imported first by main.tsx: the address is / before anything else of the shell runs or asks the
// network.

import { readoutAsked } from '@/lib/keyboard-readout';
import { savePrefs } from '@/runtime/term-look';
import { captureAddress, readLook, type Landing } from './address';

const look = readLook(location);
// The keyboard diagnostic, asked for by the address the page was loaded with.
export const readout = readoutAsked(location.search);
export const landing: Landing = captureAddress(location, history);
// Kept in this origin's storage, where everything that draws a terminal here reads it; a start
// without one keeps what was kept last.
if (look !== null) savePrefs(look);
