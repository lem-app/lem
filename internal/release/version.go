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

package release

import (
	"cmp"
	"fmt"
	"regexp"
	"strconv"
)

// Version is a release version, X.Y.Z or X.Y.Z-rc.N (ADR-0005 §4.2). Its
// String is also the name of the version directory ~/.local/lib/lem/V/.
type Version struct {
	Major, Minor, Patch uint32
	RC                  uint32 // 0 for a release; N for -rc.N (N >= 1)
}

// versionRE is the only version form: decimal without leading zeros,
// at most nine digits per number, and the optional -rc.N prerelease.
var versionRE = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(?:-rc\.([1-9][0-9]{0,8}))?$`)

// ParseVersion parses X.Y.Z or X.Y.Z-rc.N, without a leading v.
func ParseVersion(s string) (Version, error) {
	m := versionRE.FindStringSubmatch(s)
	if m == nil {
		return Version{}, fmt.Errorf("release: %q is not a version X.Y.Z or X.Y.Z-rc.N", s)
	}
	n := func(s string) uint32 {
		if s == "" {
			return 0
		}
		v, _ := strconv.ParseUint(s, 10, 32) // at most nine digits
		return uint32(v)
	}
	return Version{Major: n(m[1]), Minor: n(m[2]), Patch: n(m[3]), RC: n(m[4])}, nil
}

// IsVersionDir reports whether name is a version directory's name. The
// uninstaller computes its delete set from names of this form only.
func IsVersionDir(name string) bool { return versionRE.MatchString(name) }

func (v Version) String() string {
	s := fmt.Sprintf("%d.%d.%d", v.Major, v.Minor, v.Patch)
	if v.RC != 0 {
		s += fmt.Sprintf("-rc.%d", v.RC)
	}
	return s
}

// Compare orders versions by SemVer 2.0: X.Y.Z-rc.N comes before X.Y.Z.
func (v Version) Compare(w Version) int {
	if c := cmp.Compare(v.Major, w.Major); c != 0 {
		return c
	}
	if c := cmp.Compare(v.Minor, w.Minor); c != 0 {
		return c
	}
	if c := cmp.Compare(v.Patch, w.Patch); c != 0 {
		return c
	}
	switch {
	case v.RC == w.RC:
		return 0
	case v.RC == 0:
		return 1
	case w.RC == 0:
		return -1
	}
	return cmp.Compare(v.RC, w.RC)
}
