// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !darwin

package main

import "io"

func startEngineLog(io.Writer) (stop func()) { return func() {} }
