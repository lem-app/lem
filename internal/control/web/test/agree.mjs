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

// Prints, as JSON, what lem-protocol.js computes for every browser-role
// vector. internal/protocol's TestGoAndJSAgree runs this and compares it
// with Go's own results, case by case: not with the files' expectations,
// so the two implementations are checked against each other directly.

import { computeOutputs, loadVectors } from './vectors.mjs';

process.stdout.write(JSON.stringify(await computeOutputs(loadVectors())));
