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

// Package release verifies a Lem release (ADR-0005 §5): the minisign
// signature over the manifest lem-release.txt against a key set compiled
// into the binary, the manifest's v2 grammar, and the engine tarball, which
// is copied into a staging directory while it is hashed and read only from
// that copy afterwards, through a frozen allowlist of archive entries.
//
// Order is fixed and every step refuses with a typed error:
//
//  1. Verify checks the signature over the exact manifest bytes (Ed25519
//     over BLAKE2b-512, the pinned key, the global signature) before one
//     byte of the manifest is parsed, then parses it and checks the
//     trusted comment "lem-release v2 X.Y.Z".
//  2. Stage copies the selected tarball (by its computed name for this
//     architecture) into a 0700 directory while hashing it; the source is
//     never opened again.
//  3. Archive walks only the staged copy: regular files on the allowlist,
//     no links, devices, absolute paths or "..", modes within 0755, at most
//     128 MiB in all, and a lem binary for this architecture.
//
// What is a cross-version contract (§8.1) is frozen here: the manifest
// grammar v2 with its open set of format kinds, and the allowlist
// patterns. Changing either is an ADR change.
package release
