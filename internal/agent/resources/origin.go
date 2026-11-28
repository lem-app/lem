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

package resources

import (
	"crypto/sha256"
	"encoding/base32"
	"encoding/binary"
	"fmt"
	"strconv"
	"strings"
)

// Origins is the agent's configuration of resource origins (ADR-0003 §3,
// §8): the origin suffix, and the scheme and port the resource origins
// are served on. It is configuration, like cp_origin; nothing in a stream
// open or a permit changes it.
type Origins struct {
	Suffix string // e.g. "u.lem.gg"; "" disables the Origin rewrite (every Origin is then foreign)
	Scheme string // "https" (default), or "http" for the development profile
	Port   int    // 0 for the scheme's default
}

func (o Origins) validate() error {
	switch o.Scheme {
	case "", "https", "http":
	default:
		return fmt.Errorf("resources: origin scheme %q", o.Scheme)
	}
	if o.Port < 0 || o.Port > 65535 {
		return fmt.Errorf("resources: origin port %d", o.Port)
	}
	if o.Suffix != "" && (strings.ToLower(o.Suffix) != o.Suffix || strings.ContainsAny(o.Suffix, "/:@ ") || strings.HasPrefix(o.Suffix, ".")) {
		return fmt.Errorf("resources: origin suffix %q", o.Suffix)
	}
	return nil
}

var base32Lower = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)

// AppOrigin is an app resource's own origin for the viewing user (ADR-0003
// §3):
//
//	core = base32lower(SHA-256(D("lem-origin-v1") ‖ str16(cp_origin) ‖
//	       str16(user_id) ‖ str16(machine_id) ‖ str16(resource_id)))[0:20]
//	app origin = <scheme>://a<core>.<origin_suffix>[:port]
//
// The inputs come from enrollment (cp_origin, machine_id), the lease's
// verified principal (user_id) and the lease's single resource.
func (o Origins) AppOrigin(cpOrigin, userID, machineID, resourceID string) (string, error) {
	if o.Suffix == "" {
		return "", nil
	}
	b := append([]byte("lem-origin-v1"), 0)
	for _, s := range []string{cpOrigin, userID, machineID, resourceID} {
		if len(s) < 1 || len(s) > 255 {
			return "", fmt.Errorf("resources: origin input %q", s)
		}
		for i := 0; i < len(s); i++ {
			if s[i] < 0x21 || s[i] > 0x7e {
				return "", fmt.Errorf("resources: origin input %q", s)
			}
		}
		b = binary.BigEndian.AppendUint16(b, uint16(len(s)))
		b = append(b, s...)
	}
	sum := sha256.Sum256(b)
	core := base32Lower.EncodeToString(sum[:])[:20]
	scheme := o.Scheme
	if scheme == "" {
		scheme = "https"
	}
	origin := scheme + "://a" + core + "." + o.Suffix
	if o.Port != 0 && !(scheme == "https" && o.Port == 443) && !(scheme == "http" && o.Port == 80) {
		origin += ":" + strconv.Itoa(o.Port)
	}
	return origin, nil
}
