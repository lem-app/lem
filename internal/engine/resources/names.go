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
	"strings"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
)

// The engine is the one place the unique-name rule holds, because it owns the state; a client's check races.
// Rows that already share a name are left; a rename that keeps its own name (recasing) is never refused.

func sameName(a, b string) bool {
	return strings.EqualFold(strings.TrimSpace(a), strings.TrimSpace(b))
}

func nameHolder(st *state.State, kind resource.Kind, label, except string) string {
	for _, r := range st.Resources {
		if r.Ref.Kind == kind && r.Ref.ID != except && sameName(r.Label, label) {
			return r.Ref.ID
		}
	}
	return ""
}

// Call with opMu held, inside the update that adds the operation.
func (m *Manager) nameTaken(st *state.State, kind resource.Kind, label, except string) *resource.Error {
	holder := nameHolder(st, kind, label, except)
	if kind == resource.KindApp && holder == "" {
		for id, l := range m.creating {
			if id != except && sameName(l, label) {
				holder = id
				break
			}
		}
	}
	if holder == "" {
		return nil
	}
	noun := "a terminal"
	if kind == resource.KindApp {
		noun = "an app"
	}
	// The message says nothing of the holder but that it exists.
	return resource.Errorf(resource.ErrNameTaken, "This machine already has "+noun+" named "+strings.TrimSpace(label)+".", holder)
}

func freeName(st *state.State, kind resource.Kind, base string) string {
	name := base
	for n := 2; nameHolder(st, kind, name, "") != ""; n++ {
		name = fmt.Sprintf("%s %d", base, n)
	}
	return name
}
