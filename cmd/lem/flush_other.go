// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
