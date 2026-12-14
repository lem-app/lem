// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !darwin

package loopback

import "errors"

func systemTables() (Tables, bool, error) { return Tables{}, false, nil }

func processName(int32, uint32) (string, bool) { return "", false }

// A darwin table here (a test's) has no program, and the resolve fails closed.
func pidProgram(int32, uint32) (identity, error) {
	return identity{}, errors.New("no kern.procargs2 on this platform")
}

// A darwin table here (a test's) has no holders, and the resolve fails closed.
func socketHolders(uint32, []Socket) ([]int32, error) {
	return nil, errors.New("no proc_info on this platform")
}
