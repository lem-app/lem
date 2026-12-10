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

// Command vtnone is a THROWAWAY SPIKE: the size baseline (same imports as
// vtcgo and vtwasm, no terminal library) and the dump comparator.
//
//	vtnone cmp REF.json GOT.json
package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"sort"

	"lem.spike/libghosttyvt/dump"
)

var _ = http.DefaultClient

func load(p string) dump.State {
	b, err := os.ReadFile(p)
	if err != nil {
		panic(err)
	}
	var s dump.State
	if err := json.Unmarshal(b, &s); err != nil {
		panic(err)
	}
	return s
}

func main() {
	if len(os.Args) != 4 || os.Args[1] != "cmp" {
		fmt.Fprintln(os.Stderr, "usage: vtnone cmp REF.json GOT.json")
		os.Exit(2)
	}
	a, b := load(os.Args[2]), load(os.Args[3])
	diffs, stats := dump.Compare(a, b, 25)
	var keys []string
	for k := range stats {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	fmt.Printf("cmp %s vs %s:", os.Args[2], os.Args[3])
	for _, k := range keys {
		fmt.Printf(" %s=%d", k, stats[k])
	}
	fmt.Println()
	for _, d := range diffs {
		fmt.Println("   ", d)
	}
}
