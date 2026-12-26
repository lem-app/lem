// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"fmt"
	"io"

	"github.com/lem-app/lem/internal/release"
)

// Prints "VERSION COMMIT" of the signed manifest in a directory, for deploy/bin/lem-offer-release,
// which runs it in a bare container.
func verifyRelease(ks release.KeySet, args []string, stdout, stderr io.Writer) int {
	if len(args) != 1 {
		fmt.Fprintln(stderr, "usage: lem-control verify-release DIR")
		return 2
	}
	rel, err := release.ReadDir(ks, args[0])
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintf(stdout, "%s %s\n", rel.Manifest.Version, rel.Manifest.Commit)
	return 0
}
