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

/**
 * The shell's first act (ADR-0014 §6): main.tsx imports this module before
 * any other, so the address is / before anything else of the shell runs or
 * asks anything of the network. What it was is kept here, in memory only.
 */

import { captureAddress, type Landing } from './address';

export const landing: Landing = captureAddress(location, history);
