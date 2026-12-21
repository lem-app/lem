// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Prints the fixed test browser of each person the harness signs in as, by name, for the
// browser suite to seed its contexts with. The probe derives the same browsers itself
// (devicetest.Fixture), so one source makes both, and no key is kept in the repository.
package main

import (
	"encoding/json"
	"os"

	"github.com/lem-app/lem/internal/protocol/devicetest"
)

// The people of e2e/compose.yaml's identity providers who can sign in.
var people = []string{"alice", "alice-gh", "bob", "dave", "erin"}

func main() {
	out := map[string]devicetest.Seed{}
	for _, p := range people {
		out[p] = devicetest.Fixture(p).Seed()
	}
	e := json.NewEncoder(os.Stdout)
	e.SetIndent("", "  ")
	if err := e.Encode(out); err != nil {
		os.Exit(1)
	}
}
