// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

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
