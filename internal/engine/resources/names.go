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

// Names (ADR-0004 implementation notes, "Unique names"). On one machine no
// two terminals share a name and no two apps do; a terminal and an app
// may. A resource's name is its label. Two labels are the same name when,
// with leading and trailing white space (unicode.IsSpace) trimmed, they
// are equal under Unicode simple case folding (strings.EqualFold):
// "Shell", " shell" and "SHELL" are all "shell".
//
// Every row of the kind in the state file holds its name, whatever its
// state: a stopped or failed terminal keeps it until it is pruned, an app
// until it is deleted. A running app.create holds its name too
// (Manager.creating), since its row is only added when it finishes.
// Quarantined rows hold none. Rows that already share a name, made before
// the rule, are left as they are: the rule applies to new names only.
//
// A rename (terminal.rename, app.rename) is held to the same rule, with
// the resource itself left out: a name only it holds is free for it. A
// rename that keeps the name (a change of case or of outer spaces, or
// none at all) is never refused, so a duplicate made before the rule can
// still be recased; renamed to another name, it must be free.
//
// The engine is the one place the rule holds, because it owns the state; a
// client's own check is a courtesy and races with every other device.

// sameName reports whether two labels are the same name.
func sameName(a, b string) bool {
	return strings.EqualFold(strings.TrimSpace(a), strings.TrimSpace(b))
}

// nameHolder returns the ID of a row of kind in st, other than except,
// that holds label's name, or "".
func nameHolder(st *state.State, kind resource.Kind, label, except string) string {
	for _, r := range st.Resources {
		if r.Ref.Kind == kind && r.Ref.ID != except && sameName(r.Label, label) {
			return r.Ref.ID
		}
	}
	return ""
}

// nameTaken is name_taken if a resource of kind other than except (the
// one a rename renames; "" for a create) holds label's name: a row in st,
// or a running app.create. Call it with opMu held, inside the update that
// adds the operation (ApplyOperation's write-ahead).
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
	// The name as this request gave it, trimmed (never blank: ValidateNewLabel):
	// the message says nothing of the holder but that it exists. Its ID
	// stays in the journal.
	return resource.Errorf(resource.ErrNameTaken, "This machine already has "+noun+" named "+strings.TrimSpace(label)+".", holder)
}

// freeName is base if no row of kind in st holds that name, otherwise
// "base N" for the lowest N from 2 that none holds.
func freeName(st *state.State, kind resource.Kind, base string) string {
	name := base
	for n := 2; nameHolder(st, kind, name, "") != ""; n++ {
		name = fmt.Sprintf("%s %d", base, n)
	}
	return name
}
