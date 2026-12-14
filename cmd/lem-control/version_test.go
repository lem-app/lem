// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"strconv"
	"testing"

	"github.com/lem-app/lem/internal/cp/store"
)

// deploy/bin/lem-deploy.sh compares the output as a number.
func TestSchema(t *testing.T) {
	var b bytes.Buffer
	if !printSchema([]string{"schema"}, &b) || b.String() != strconv.Itoa(store.Latest())+"\n" {
		t.Fatalf("schema: %q", b.String())
	}
	if store.Latest() < 18 {
		t.Fatalf("store.Latest() = %d: not the newest migration", store.Latest())
	}
	for _, args := range [][]string{nil, {"version"}, {"schema", "x"}} {
		if printSchema(args, &b) {
			t.Errorf("%q taken for schema", args)
		}
	}
}
