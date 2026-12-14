// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !linux

package adminweb

import "net"

// peerUID is unknown off Linux: the dashboard's socket is a Linux host's.
func peerUID(*net.UnixConn) (uint32, bool) { return 0, false }
