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
	"fmt"
	"strconv"
	"strings"

	"github.com/lem-app/lem/internal/protocol"
)

type Origins struct {
	Suffix string // "" until hello_ack: every Origin is then foreign
	Port   int
}

func (o Origins) validate() error {
	if o.Port < 0 || o.Port > 65535 || o.Port == 443 {
		return fmt.Errorf("resources: origin port %d", o.Port)
	}
	if o.Suffix != "" && (strings.ToLower(o.Suffix) != o.Suffix || strings.ContainsAny(o.Suffix, "/:@ ") || strings.HasPrefix(o.Suffix, ".")) {
		return fmt.Errorf("resources: origin suffix %q", o.Suffix)
	}
	return nil
}

// Must equal lem-label.js resourceOrigin; both are checked against protocol/vectors/origin-v1.json.
func (o Origins) AppOrigin(cpOrigin, userID, machineID, resourceID string) (string, error) {
	if o.Suffix == "" {
		return "", nil
	}
	host, err := protocol.OriginHost(cpOrigin, userID, machineID, resourceID, o.Suffix)
	if err != nil {
		return "", fmt.Errorf("resources: %w", err)
	}
	origin := "https://" + host
	if o.Port != 0 {
		origin += ":" + strconv.Itoa(o.Port)
	}
	return origin, nil
}

func (m *Manager) SetOrigins(o Origins) error {
	if err := o.validate(); err != nil {
		return err
	}
	m.origMu.Lock()
	m.origins = o
	m.origMu.Unlock()
	return nil
}

func (m *Manager) currentOrigins() Origins {
	m.origMu.Lock()
	defer m.origMu.Unlock()
	return m.origins
}
