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

//go:build !lem_testkeys

package release

// pinnedKeys is the production key set {K} (ADR-0005 §5.1).
//
// It is empty until the signing-key ceremony (ADR-0005 implementation
// notes): a binary built from this tree verifies no release at all and
// says so (ErrNoKeys). The ceremony adds exactly one line here, K's
// public key as `minisign -P` prints it, and install.sh pins the same key.
var pinnedKeys = [...]string{}

const testKeysBuild = false
