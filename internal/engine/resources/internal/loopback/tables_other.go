// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !darwin

package loopback

import "errors"

// systemTables is darwin's listener table; elsewhere (ok false) the
// tables are /proc/net/tcp and tcp6.
func systemTables() (Tables, bool, error) { return Tables{}, false, nil }

// processName is darwin's process name by PID; elsewhere names come from
// /proc (discover.go), and a darwin table (a test's) gets none.
func processName(int32, uint32) (string, bool) { return "", false }

// pidProgram is darwin's program by PID (program.go); elsewhere a darwin
// table (a test's) has none, and the resolve fails closed.
func pidProgram(int32, uint32) (identity, error) {
	return identity{}, errors.New("no kern.procargs2 on this platform")
}

// socketHolders is darwin's holders of listening sockets (program.go);
// elsewhere a darwin table (a test's) has none, and the resolve fails
// closed.
func socketHolders(uint32, []Socket) ([]int32, error) {
	return nil, errors.New("no proc_info on this platform")
}
