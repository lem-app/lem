// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !race

package screen

const raceBuild = false

// raceShare is how many of n random cases a test takes in this build.
func raceShare(n int) int { return n }
