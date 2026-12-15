// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package tmux

import "github.com/lem-app/lem/internal/engine/resources/internal/hostuser"

// The account and boot parsers live in hostuser; their tests stay here while the macOS lane
// runs this package's by name.
var (
	parseMasterPasswd    = hostuser.ParseMasterPasswd
	lookupAccountBSD     = hostuser.LookupAccountBSD
	parseBootSessionUUID = hostuser.ParseBootSessionUUID
)

const fallbackShell = hostuser.FallbackShell
