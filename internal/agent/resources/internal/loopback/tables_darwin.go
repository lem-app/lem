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

//go:build darwin

package loopback

import (
	"errors"
	"fmt"

	"golang.org/x/sys/unix"
)

// systemTables reads the listener tables from the net.inet.tcp.pcblist_n
// sysctl, which an unprivileged process may read in full, every user's
// sockets included (ADR-0008 §6.6.1), and parses them (ParsePcblist). ok
// is always true on darwin: there is no /proc to fall back to.
func systemTables() (t Tables, ok bool, err error) {
	// The kernel sizes the buffer at the first call and fills it at the
	// second; ENOMEM means sockets were opened in between. A few tries,
	// then fail closed.
	for range 3 {
		var buf []byte
		buf, err = unix.SysctlRaw("net.inet.tcp.pcblist_n")
		if errors.Is(err, unix.ENOMEM) {
			continue
		}
		if err != nil {
			break
		}
		t, err = ParsePcblist(buf)
		return t, true, err
	}
	return Tables{}, true, fmt.Errorf("sysctl net.inet.tcp.pcblist_n: %w", err)
}
