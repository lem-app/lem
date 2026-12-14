// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Prints, as JSON, what lem-protocol.js computes for every browser-role
// vector. internal/protocol's TestGoAndJSAgree runs this and compares it
// with Go's own results, case by case: not with the files' expectations,
// so the two implementations are checked against each other directly.

import { computeOutputs, loadVectors } from './vectors.mjs';

process.stdout.write(JSON.stringify(await computeOutputs(loadVectors())));
