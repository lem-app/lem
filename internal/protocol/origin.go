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

package protocol

import (
	"crypto/sha256"
	"encoding/base32"
	"regexp"
	"strings"
)

// ADR-0003 §3 resource origins, the Go counterpart of
// internal/control/web/lem-label.js; both are checked against
// protocol/vectors/origin-v1.json. The control plane needs IsOriginHost to
// route label hosts, and OriginHost to know which resource a host names.

// DomainOrigin tags the label derivation.
const DomainOrigin = "lem-origin-v1"

// OriginCoreLength is the label core's length: 100 bits of base32.
const OriginCoreLength = 20

var portRE = regexp.MustCompile(`:[0-9]+$`)

var b32lower = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)

// OriginCore returns
//
//	base32lower(SHA-256(D("lem-origin-v1") ‖ str16(cp_origin) ‖ str16(user_id) ‖
//	            str16(machine_id) ‖ str16(resource_id)))[0:20]
//
// resourceID must be an exact trm_ or app_ ID; userID is the viewing user.
func OriginCore(cpOrigin, userID, machineID, resourceID string) (string, error) {
	if err := ValidateOrigin(cpOrigin); err != nil {
		return "", err
	}
	if _, err := OriginPrefix(resourceID); err != nil {
		return "", err
	}
	b := appendDomain(make([]byte, 0, 128), DomainOrigin)
	var err error
	for _, f := range [...]struct{ name, v string }{
		{"cp_origin", cpOrigin}, {"user_id", userID}, {"machine_id", machineID}, {"resource_id", resourceID},
	} {
		if b, err = appendStr16(b, f.name, f.v); err != nil {
			return "", err
		}
	}
	h := sha256.Sum256(b)
	return b32lower.EncodeToString(h[:])[:OriginCoreLength], nil
}

// OriginPrefix is "r" for a terminal ID and "a" for an app ID.
func OriginPrefix(resourceID string) (string, error) {
	switch {
	case validResourceID(KindTerminal, resourceID):
		return "r", nil
	case validResourceID(KindApp, resourceID):
		return "a", nil
	}
	return "", fieldErr("resource_id", "not an exact trm_ or app_ ID")
}

// OriginHost is the resource's host name, without a port.
func OriginHost(cpOrigin, userID, machineID, resourceID, suffix string) (string, error) {
	core, err := OriginCore(cpOrigin, userID, machineID, resourceID)
	if err != nil {
		return "", err
	}
	p, _ := OriginPrefix(resourceID)
	return p + core + "." + suffix, nil
}

// TabPrefix is the label kind of a resource's own tab (ADR-0014 §3): the
// tab's shell runs at the top of t<core>, the resource's own core, and
// frames its a or r origin. Only the control plane knows it: no frame runs
// on a t host, and lem-label.js keeps [ar].
const TabPrefix = "t"

// TabHost returns the host of a resource's own tab: OriginHost with the
// prefix swapped to t.
func TabHost(cpOrigin, userID, machineID, resourceID, suffix string) (string, error) {
	core, err := OriginCore(cpOrigin, userID, machineID, resourceID)
	if err != nil {
		return "", err
	}
	return TabPrefix + core + "." + suffix, nil
}

// IsOriginHost reports whether a Host header value names a label host the
// control plane serves under suffix: lower-cased, port stripped, then
// ^[art][a-z2-7]{20}\.<suffix>$ exactly (a resource origin, a or r, or a
// resource's own tab, t: ADR-0014 §12). Nothing is derived from the first
// dot.
func IsOriginHost(host, suffix string) bool {
	if suffix == "" {
		return false
	}
	// The port is stripped only when there is one: "host:" (an empty port,
	// which net.SplitHostPort accepts) is not a label host, as in JS.
	name := portRE.ReplaceAllString(host, "")
	re := regexp.MustCompile(`^[art][a-z2-7]{20}\.` + regexp.QuoteMeta(strings.ToLower(suffix)) + `$`)
	return re.MatchString(strings.ToLower(name))
}
