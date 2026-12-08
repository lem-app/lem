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
 * The configuration a resource frame acts on (ADR-0003 §8.4). The control
 * plane splices these values in as it serves this file, as it stamps BUILD
 * (each placeholder below appears exactly once in this file):
 *
 *   BUILD          the 12-hex build stamp of this deploy
 *   CP_ORIGIN      LEM_PUBLIC_ORIGIN, the dashboard origin (cp_origin)
 *   ORIGIN_SUFFIX  LEM_ORIGIN_SUFFIX, e.g. u.lem.gg
 *   ORIGIN_PORT    LEM_ORIGIN_PORT, or the empty string for the default port
 *   OWN_TAB        "on" where the control plane serves resources in their own
 *                  tab (ADR-0014, its deployment switch), else the empty
 *                  string: a frame then admits its tab shell as a parent too
 *
 * Nothing is derived from location's first dot. A file served without the
 * splice keeps the placeholders, which fail validation, so the frame stays
 * inert rather than trusting a guess; OWN_TAB unspliced is not "on", so off.
 */

export const BUILD = '__BB_BUILD__';
export const CP_ORIGIN = '__LEM_PUBLIC_ORIGIN__';
export const ORIGIN_SUFFIX = '__LEM_ORIGIN_SUFFIX__';
export const ORIGIN_PORT = '__LEM_ORIGIN_PORT__';
export const OWN_TAB = '__LEM_OWN_TAB__';
