// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/**
 * The shell's first act: main.tsx imports this module before
 * any other, so the address is / before anything else of the shell runs or
 * asks anything of the network. What it was is kept here, in memory only.
 */

import { captureAddress, type Landing } from './address';

export const landing: Landing = captureAddress(location, history);
