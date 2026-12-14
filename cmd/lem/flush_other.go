// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !linux && !darwin

package main

import "os"

// The engine ships for Linux, WSL2 and macOS only; another platform needs its own flush first.
func flushInput(*os.File) {}

func sameTerminal(_, _ *os.File) bool { return false }
