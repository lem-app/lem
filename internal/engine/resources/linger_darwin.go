// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build darwin

package resources

// lingerEnabled is always false on darwin: a LaunchAgent runs only while
// its user is logged in to the GUI, and nothing per user outlives a logout.
// The dashboard's "stops at logout" notice then shows.
func lingerEnabled() bool { return false }
