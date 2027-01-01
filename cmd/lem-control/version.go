// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"fmt"
	"io"
	"sync"

	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/release"
)

// Set by the release build with -ldflags "-X main.commit=SHA". The version is not compiled in: a
// release candidate and the stable release promoted from it ship the same binary. The release
// image (deploy/control/Dockerfile.release) keeps the release's signed manifest beside it, and the
// version is read from there.
var commit = "unknown"

var releaseVersion = sync.OnceValue(func() string { return release.SelfVersion(commit) })

// "dev" for a build with no release manifest of its own (one built from source).
func version() string {
	if v := releaseVersion(); v != "" {
		return v
	}
	return "dev"
}

// The control versions that this build takes from an engine, for the check of a built release.
func printProtocol(args []string, w io.Writer) bool {
	if len(args) != 2 || args[0] != "version" || args[1] != "--protocol" {
		return false
	}
	for _, v := range live.SupportedProto {
		fmt.Fprintln(w, v)
	}
	return true
}

func printVersion(args []string, w io.Writer) bool {
	if len(args) != 1 || args[0] != "version" {
		return false
	}
	v := releaseVersion()
	if v == "" {
		v = "unknown"
	}
	fmt.Fprintf(w, "lem-control %s (commit %s)\n", v, commit)
	return true
}

// Reads no configuration and opens no database: the deploy script runs it in a
// bare container to learn whether an image would migrate the database.
func printSchema(args []string, w io.Writer) bool {
	if len(args) != 1 || args[0] != "schema" {
		return false
	}
	fmt.Fprintf(w, "%d\n", store.Latest())
	return true
}
