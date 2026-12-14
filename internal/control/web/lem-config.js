// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The control plane splices each placeholder in as it serves this file (each appears exactly once).
// An unspliced placeholder fails validation, so the frame stays inert; OWN_TAB unspliced is off.

export const BUILD = '__BB_BUILD__';
export const CP_ORIGIN = '__LEM_PUBLIC_ORIGIN__';
export const ORIGIN_SUFFIX = '__LEM_ORIGIN_SUFFIX__';
export const ORIGIN_PORT = '__LEM_ORIGIN_PORT__';
export const OWN_TAB = '__LEM_OWN_TAB__';
