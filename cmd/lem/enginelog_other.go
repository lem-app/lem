// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !darwin

package main

import "io"

// startEngineLog does nothing off darwin: on Linux the journal keeps the
// engine's output (lem-engine.service).
func startEngineLog(io.Writer) (stop func()) { return func() {} }
