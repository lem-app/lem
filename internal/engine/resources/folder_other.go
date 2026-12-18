// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !linux

package resources

const searchFlags = dirFlags

// openNoLinks opens path one folder at a time, none of them a link.
func openNoLinks(path string) (int, error) { return walkFolder(path) }
