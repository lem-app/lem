// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Prints what lem-wire.js decides for every wire vector, as JSON.
// internal/protocol/wire's TestGoAndJSAgreeWire compares it with Go.

import { computeWire, loadSchema, loadWireVectors } from './wire-vectors.mjs';

process.stdout.write(JSON.stringify(computeWire(loadSchema(), loadWireVectors())));
