// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build race

package screen

// The floods write hundreds of megabytes through one goroutine to test
// limits; under the race detector they take minutes and can find no race.
const raceBuild = true

// raceShare is how many of n random cases a test takes in this build.
func raceShare(n int) int { return n / 8 }
