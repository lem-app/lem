// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"fmt"
	"strconv"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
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

func TestProtocol(t *testing.T) {
	var b bytes.Buffer
	if !printProtocol([]string{"version", "--protocol"}, &b) || !strings.HasPrefix(b.String(), "1\n") || !strings.HasSuffix(b.String(), fmt.Sprintf("\n%d\n", wire.NewestOffered)) {
		t.Fatalf("version --protocol: %q", b.String())
	}
	for _, args := range [][]string{nil, {"version"}, {"version", "--keys"}} {
		if printProtocol(args, &b) {
			t.Errorf("%q taken for version --protocol", args)
		}
	}
}
