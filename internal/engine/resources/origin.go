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

// Origins is the engine's configuration of resource origins (ADR-0003 §3,
// §8): the origin suffix and the explicit port the resource origins are
// served on. The control plane delivers both in hello_ack (ADR-0002
// implementation notes N1); nothing in a stream open or a permit changes
// them. Resource origins are always https (ADR-0003 §8.4).
type Origins struct {
	Suffix string // e.g. "u.lem.gg"; "" until hello_ack (every Origin is then foreign)
	Port   int    // 0 for 443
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

// AppOrigin is an app resource's own origin for the viewing user (ADR-0003
// §3): exactly the browser's location.origin in that app's frames
// (lem-label.js resourceOrigin). Both sides are checked against
// protocol/vectors/origin-v1.json:
//
//	https://<protocol.OriginHost(cp_origin, user_id, machine_id, resource_id, suffix)>[:port]
//
// The inputs come from enrollment (cp_origin, machine_id), the lease's
// verified principal (user_id) and the lease's single resource.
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

// SetOrigins replaces the resource-origin configuration. The transport
// calls it with each hello_ack's origin_suffix and origin_port, before any
// connection of that session can open a stream; app streams opened after
// it use the new values.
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
