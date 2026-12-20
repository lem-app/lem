// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !linux

package herdr

import (
	"errors"
	"net"
)

// Elsewhere than Linux a process's arguments and environment are not read here: no client is
// known for herdr's, and nothing is asked.
func procName(int) string { return "" }

func procText(int, string) ([]string, bool) { return nil, false }

func peerOf(*net.UnixConn) (int, int, error) { return -1, 0, errors.ErrUnsupported }

func procStart(int) (uint64, bool) { return 0, false }
