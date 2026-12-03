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

//go:build !linux && !darwin

package main

import "os"

// flushInput does nothing off Linux and darwin: the engine runs on Linux
// (and WSL2) and macOS; another platform needs its own flush before it
// ships.
func flushInput(*os.File) {}

// sameTerminal is unknown off Linux: stdin and stdout are not used as the
// console, and the controlling terminal is (openConsole).
func sameTerminal(_, _ *os.File) bool { return false }
