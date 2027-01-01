// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !linux

package resources

import "github.com/lem-app/lem/internal/engine/resources/internal/peer"

const searchFlags = dirFlags

// folderOfProcess is asked of an agent in a pane of a multiplexer, which is followed on Linux alone.
func folderOfProcess(peer.Process) (string, bool) { return "", false }

// openNoLinks opens path one folder at a time, none of them a link.
func openNoLinks(path string) (int, error) { return walkFolder(path) }
