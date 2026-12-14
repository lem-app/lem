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

// The control plane splices each placeholder in as it serves this file (each appears exactly once).
// An unspliced placeholder fails validation, so the frame stays inert; OWN_TAB unspliced is off.

export const BUILD = '__BB_BUILD__';
export const CP_ORIGIN = '__LEM_PUBLIC_ORIGIN__';
export const ORIGIN_SUFFIX = '__LEM_ORIGIN_SUFFIX__';
export const ORIGIN_PORT = '__LEM_ORIGIN_PORT__';
export const OWN_TAB = '__LEM_OWN_TAB__';
