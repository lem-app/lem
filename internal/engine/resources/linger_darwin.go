// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build darwin

package resources

// A LaunchAgent runs only while its user is logged in to the GUI.
func lingerEnabled() bool { return false }
